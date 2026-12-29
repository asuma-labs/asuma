import chalk from 'chalk';
import pino from 'pino';
import readline from 'readline';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import makeWASocket, {
    useSqliteAuthState,
    useMultiFileAuthState,
    DisconnectReason,
    makeCacheableSignalKeyStore,
    jidDecode,
    Browsers,
    proto,
} from '@whiskeysockets/baileys';
import { config, init } from './config.js';
import { setupBot } from './src/lib/setup.js';
import { smsg } from './src/core/serialize.js';
import { lidConverter } from './src/lib/lidConverter.js';

const require = createRequire(import.meta.url);

process.on('uncaughtException', (err) => console.log('❌ Uncaught Exception:', err));
process.on('unhandledRejection', (reason) => console.log('❌ Unhandled Rejection:', reason));

const USE_PAIRING_CODE = true;
const MESSAGE_STORE_LIMIT = 1024;
const GROUP_CACHE_TTL_MS = 5 * 60 * 1000;

const FATAL_REASONS = {
    [DisconnectReason.badSession]: 'Session rusak. Periksa session sebelum pairing ulang.',
    [DisconnectReason.connectionReplaced]: 'Sesi digantikan oleh koneksi baru.',
    [DisconnectReason.loggedOut]: 'Bot di-logout. Pairing ulang diperlukan.',
    [DisconnectReason.forbidden]: 'Akun ditolak WhatsApp. Periksa akun bot.',
    [DisconnectReason.multideviceMismatch]: 'Versi multi-device tidak cocok.',
};

let pairingNumber = null;
let handlerModule = null;
let authHandle = null;
let socket = null;
const groupCache = new Map();
const messageStore = new Map();

const ask = (query) => new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(query, (answer) => {
        rl.close();
        resolve(answer);
    });
});

const decodeJid = (jid) => {
    if (!jid) return jid;
    if (/:\d+@/gi.test(jid)) {
        const decoded = jidDecode(jid);
        return decoded?.user && decoded?.server ? `${decoded.user}@${decoded.server}` : jid;
    }
    return jid;
};

const isInternalMessage = (key) => {
    const id = key.id || '';
    return id.startsWith('3EB0')
        || (id.startsWith('BAE5') && id.length === 16)
        || (key.fromMe && id.includes('BAE5'));
};

const getHandler = async () => {
    if (!handlerModule) handlerModule = (await import('./Asuma.js')).default;
    return handlerModule;
};

const requestPairing = async (Ditss) => {
    if (!pairingNumber) {
        const input = await ask(chalk.blue('Masukkan nomor WhatsApp bot:\nNomor: '));
        pairingNumber = input.trim().replace(/[^0-9]/g, '');
        if (pairingNumber.length < 8 || pairingNumber.length > 15) {
            pairingNumber = null;
            throw new Error('Nomor harus format internasional 8-15 digit.');
        }
    }
    console.log(chalk.yellow('Meminta kode pairing...'));
    const code = await Ditss.requestPairingCode(pairingNumber);
    console.log(chalk.green(`\nKode pairing: ${code}\n`));
};

const messageStoreKey = (key) => `${key.remoteJid}:${key.id}:${key.fromMe ? 'me' : 'them'}`;

const rememberMessage = (mek) => {
    if (!mek?.key?.id || !mek.message) return;
    const key = messageStoreKey(mek.key);
    messageStore.delete(key);
    messageStore.set(key, mek.message);
    while (messageStore.size > MESSAGE_STORE_LIMIT) {
        messageStore.delete(messageStore.keys().next().value);
    }
};

const handleStatus = async (Ditss, mek) => {
    if (config.redsw !== true) return;
    try {
        await Ditss.readMessages([mek.key]);
        if (config.redswrc !== true) return;

        const sender = mek.key.participant || mek.key.participantAlt;
        await Ditss.sendMessage(
            'status@broadcast',
            { react: { text: '🫪', key: mek.key } },
            { statusJidList: [sender, decodeJid(Ditss.user.id)].filter(Boolean) }
        );
        console.log(`melihat sw dari: ${mek.pushName || 'gatau'} ${sender}`);
    } catch {}
};

const handleMessage = async (Ditss, mek, chatUpdate) => {
    if (!mek.message) return;

    if (mek.key?.remoteJid === 'status@broadcast') {
        handleStatus(Ditss, mek).catch(() => {});
        return;
    }

    if (isInternalMessage(mek.key)) return;
    if (!Ditss.public && !mek.key.fromMe && chatUpdate.type === 'notify') return;

    const m = await smsg(Ditss, mek, null);
    Ditss.saveUserLink(m).catch(() => {});
    const handler = await getHandler();
    handler(Ditss, m, chatUpdate, null);
};

const setupGroupCache = (Ditss) => {
    const fetchMetadata = Ditss.groupMetadata.bind(Ditss);

    Ditss.groupMetadata = (jid) => {
        const hit = groupCache.get(jid);
        if (hit && Date.now() - hit.time < GROUP_CACHE_TTL_MS) return hit.data;

        const data = fetchMetadata(jid);
        groupCache.set(jid, { data, time: Date.now() });
        data.catch(() => groupCache.delete(jid));
        return data;
    };

    Ditss.ev.on('groups.update', (updates) => updates.forEach(({ id }) => groupCache.delete(id)));
    Ditss.ev.on('group-participants.update', ({ id }) => groupCache.delete(id));
};

const handleConnectionClose = (lastDisconnect) => {
    const reason = lastDisconnect?.error?.output?.statusCode;
    console.log(chalk.red(`Koneksi tertutup. Alasan: ${reason}`));
    if (FATAL_REASONS[reason]) {
        console.log(chalk.red(FATAL_REASONS[reason]));
    } else if (reason === DisconnectReason.restartRequired) {
        console.log(chalk.yellow('Restart diperlukan, Baileys menyambung ulang...'));
    } else {
        console.log(chalk.yellow('Baileys menyambung ulang otomatis...'));
    }
};

const resolveSqliteDriver = () => {
    if (process.versions.bun) {
        return { name: 'bun:sqlite', module: require('bun:sqlite') };
    }
    try {
        const nodeSqlite = require('node:sqlite');
        return { name: 'node:sqlite', module: nodeSqlite };
    } catch {
        return null;
    }
};

const createAuthState = async (sessionBasePath) => {
    const dbPath = `${sessionBasePath}.db`;
    mkdirSync(dirname(dbPath), { recursive: true });

    const driver = resolveSqliteDriver();

    if (typeof useSqliteAuthState === 'function' && driver) {
        const candidateConfigs = [
            { dbPath, driver: driver.name },
            { dbPath, sqlite: driver.module },
            { dbPath, Database: driver.module.Database || driver.module.DatabaseSync },
            { dbPath },
        ];

        for (const opts of candidateConfigs) {
            try {
                const handle = await useSqliteAuthState(opts);
                if (handle?.state && typeof handle?.saveCreds === 'function') {
                    return {
                        state: handle.state,
                        saveCreds: handle.saveCreds,
                        close: typeof handle.close === 'function' ? () => handle.close() : () => {},
                    };
                }
            } catch {}
        }
    }

    if (typeof useMultiFileAuthState === 'function') {
        const folderPath = `${sessionBasePath}_auth`;
        mkdirSync(folderPath, { recursive: true });
        console.log(chalk.yellow(`useSqliteAuthState tidak kompatibel dengan driver saat ini, fallback ke multi-file: ${folderPath}`));
        const { state, saveCreds } = await useMultiFileAuthState(folderPath);
        return {
            state,
            saveCreds,
            close: () => {},
        };
    }

    throw new Error('Tidak ada auth state SQLite/multi-file yang kompatibel untuk runtime ini.');
};

async function connectToWhatsApp() {
    if (!authHandle) {
        authHandle = await createAuthState(init.session);
    }
    const { state, saveCreds } = authHandle;
    const logger = pino({ level: 'silent' });

    const Ditss = makeWASocket({
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, logger),
        },
        logger,
        browser: Browsers.ubuntu('Chrome'),
        autoConnect: false,
        markOnlineOnConnect: false,
        syncFullHistory: false,
        shouldSyncHistoryMessage: ({ syncType }) => syncType !== proto.HistorySync.HistorySyncType.RECENT
            && syncType !== proto.HistorySync.HistorySyncType.FULL,
        getMessage: async (key) => messageStore.get(messageStoreKey(key)),
        cachedGroupMetadata: async (jid) => {
            const hit = groupCache.get(jid);
            if (!hit || Date.now() - hit.time >= GROUP_CACHE_TTL_MS) return undefined;
            return hit.data.catch(() => undefined);
        },
    });
    socket = Ditss;

    setupGroupCache(Ditss);

    await setupBot(Ditss, null);

    Ditss.ev.on('lid-mapping.update', ({ lid, pn }) => {
        lidConverter.saveLid(lid, pn).catch(() => {});
    });

    Ditss.public = true;
    Ditss.decodeJid = decodeJid;

    let pairingRequested = false;

    Ditss.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr, receivedPendingNotifications } = update;

        if (connection === 'connecting') {
            console.log(chalk.yellow('Menghubungkan ke WhatsApp...'));
        }

        if (qr && !Ditss.authState.creds.registered) {
            if (USE_PAIRING_CODE) {
                if (pairingRequested) return;
                pairingRequested = true;
                try {
                    await requestPairing(Ditss);
                } catch (err) {
                    pairingRequested = false;
                    console.error(chalk.red('Gagal meminta kode pairing:'), err);
                }
            } else {
                console.log(chalk.yellow('QR Code diterima, silakan scan.'));
            }
        }

        if (connection === 'close') {
            handleConnectionClose(lastDisconnect);
        }

        if (connection === 'open') {
            console.log(chalk.green('✓ Asuma Bot terhubung ke WhatsApp'));
        }

        if (receivedPendingNotifications) {
            console.log(chalk.cyan('Semua notifikasi pending telah diterima.'));
        }
    });

    Ditss.ev.on('messaging-history.set', ({ messages }) => {
        messages.forEach(rememberMessage);
    });

    Ditss.ev.on('messages.upsert', async (chatUpdate) => {
        for (const mek of chatUpdate.messages) {
            rememberMessage(mek);
            try {
                await handleMessage(Ditss, mek, chatUpdate);
            } catch (error) {
                console.error(chalk.red('Error pesan:'), error);
            }
        }
    });

    Ditss.ev.on('creds.update', saveCreds);

    await Ditss.connect();
}

const shutdown = async () => {
    if (socket) await socket.disconnect().catch(() => {});
    if (authHandle) {
        await authHandle.saveCreds();
        authHandle.close();
    }
    process.exit(0);
};

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

connectToWhatsApp().catch((err) => console.error(chalk.red('Fatal error:'), err));
