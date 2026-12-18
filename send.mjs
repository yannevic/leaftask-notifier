import { initializeApp, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';

const APP_URL = 'https://leaftask-e9b40.web.app';
const HOUR = 60 * 60 * 1000;

initializeApp({
    credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)),
});

const db = getFirestore();
const messaging = getMessaging();

const tokenCache = new Map();
let sent = 0;

function spDate(date) {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Sao_Paulo',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).format(date);
}

async function tokensOf(uid) {
    if (!tokenCache.has(uid)) {
        const snap = await db.collection('users').doc(uid).collection('tokens').get();
        tokenCache.set(
            uid,
            snap.docs.map((d) => d.id)
        );
    }
    return tokenCache.get(uid);
}

async function push(uids, title, body) {
    for (const uid of new Set(uids)) {
        const tokens = await tokensOf(uid);
        if (tokens.length === 0) continue;

        const res = await messaging.sendEachForMulticast({
            tokens,
            notification: { title, body },
            webpush: { fcmOptions: { link: APP_URL } },
        });
        sent += res.successCount;

        const dead = [];
        res.responses.forEach((r, i) => {
            const code = r.error?.code;
            if (
                !r.success &&
                (code === 'messaging/registration-token-not-registered' ||
                    code === 'messaging/invalid-registration-token')
            ) {
                dead.push(
                    db.collection('users').doc(uid).collection('tokens').doc(tokens[i]).delete()
                );
            }
        });
        await Promise.all(dead);
    }
}

async function remindTasks() {
    const now = Date.now();
    const today = spDate(new Date(now));
    const tomorrow = spDate(new Date(now + 24 * HOUR));

    const snap = await db
        .collection('tasks')
        .where('date', '>=', today)
        .where('date', '<=', tomorrow)
        .get();

    for (const d of snap.docs) {
        const t = d.data();
        if (t.done) continue;

        const reminded = t.reminded ?? {};
        const created = t.createdAt?.toMillis?.() ?? 0;
        const members = t.members ?? [];

        if (t.time) {
            const due = new Date(`${t.date}T${t.time}:00-03:00`).getTime();

            if (!reminded.h1 && now >= due - HOUR && now < due && created < due - HOUR) {
                const mins = Math.round((due - now) / 60000);
                const falta = mins >= 55 ? '1 hora' : `${mins} min`;
                await push(members, t.title, `Falta ${falta} (${t.time})`);
                await d.ref.update({ 'reminded.h1': true });
            }

            if (!reminded.h0 && now >= due && now < due + 2 * HOUR && created < due) {
                await push(members, t.title, `É agora (${t.time})`);
                await d.ref.update({ 'reminded.h0': true });
            }
        } else {
            const seven = new Date(`${t.date}T07:00:00-03:00`).getTime();
            if (!reminded.d7 && now >= seven && created < seven) {
                await push(members, t.title, 'Para hoje');
                await d.ref.update({ 'reminded.d7': true });
            }
        }
    }
}

async function notifyInvites() {
    const snap = await db.collection('invites').get();
    for (const d of snap.docs) {
        const inv = d.data();
        if (inv.notifiedStatus === inv.status) continue;

        if (inv.status === 'pending') {
            await push(
                [inv.toUid],
                `Convite de @${inv.fromNick}`,
                `Quer te marcar em: ${inv.title}`
            );
            await d.ref.update({ notifiedStatus: 'pending' });
        } else if (inv.status === 'declined') {
            await push([inv.fromUid], `@${inv.toNick} recusou`, inv.title);
            await d.ref.update({ notifiedStatus: 'declined' });
        } else if (inv.status === 'accepted') {
            await push([inv.fromUid], `@${inv.toNick} aceitou`, inv.title);
            await d.ref.delete();
        }
    }
}

async function notifyFriendRequests() {
    const snap = await db.collection('friendRequests').get();
    for (const d of snap.docs) {
        const r = d.data();
        if (r.notifiedStatus === r.status) continue;

        if (r.status === 'pending') {
            await push([r.toUid], `@${r.fromNick}`, 'Quer ser seu amigo');
            await d.ref.update({ notifiedStatus: 'pending' });
        } else if (r.status === 'declined') {
            await push([r.fromUid], `@${r.toNick}`, 'Recusou seu pedido de amizade');
            await d.ref.update({ notifiedStatus: 'declined' });
        } else if (r.status === 'accepted') {
            await push([r.fromUid], `@${r.toNick}`, 'Aceitou seu pedido de amizade');
            await d.ref.delete();
        }
    }
}

function formatDay(date) {
    return new Date(`${date}T12:00:00Z`)
        .toLocaleDateString('pt-BR', { day: 'numeric', month: 'short', timeZone: 'UTC' })
        .replace(' de ', ' ')
        .replace('.', '');
}

async function notifyDateChanges() {
    const since = Date.now() - 2 * 24 * HOUR;
    const snap = await db.collection('tasks').where('dateChange.at', '>', since).get();

    for (const d of snap.docs) {
        const t = d.data();
        const dc = t.dateChange;
        if (!dc || t.dateChangeNotified === dc.at) continue;

        const others = (t.members ?? []).filter((u) => u !== dc.by);
        if (others.length > 0) {
            const who = await db.collection('users').doc(dc.by).get();
            const nick = who.data()?.nick ?? 'alguém';

            let body;
            if (dc.date) {
                body = `Marcou "${t.title}" para ${formatDay(dc.date)}`;
                if (dc.time) body += ` às ${dc.time}`;
            } else {
                body = `Tirou a data de "${t.title}"`;
            }
            await push(others, `@${nick}`, body);
        }
        await d.ref.update({ dateChangeNotified: dc.at });
    }
}

try {
    await remindTasks();
    await notifyInvites();
    await notifyFriendRequests();
    await notifyDateChanges();
    console.log(`Concluido: ${sent} aviso(s) enviado(s).`);
    process.exit(0);
} catch (err) {
    console.error('Erro ao enviar avisos:', err?.code ?? 'desconhecido');
    process.exit(1);
}
