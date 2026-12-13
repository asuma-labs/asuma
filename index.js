import chalk from 'chalk';
import pino from 'pino';
import readline from 'readline';
import { Boom } from '@hapi/boom';
import makeWASocket, {
    useMultiFileAuthState,
    DisconnectReason,
    makeCacheableSignalKeyStore,
    jidDecode,
    Browsers,
    fetchLatestBaileysVersion,
} from '@whiskeysockets/baileys';
import { config } from './config.js';
import { setupBot } from './src/lib/setup.js';
import { smsg } from './src/core/serialize.js';
import { useSQLiteAuthState } from './src/auth/index.js';

process.on('uncaughtException', (err) => console.log('❌ Uncaught Exception:', err));
process.on('unhandledRejection', (reason) => console.log('❌ Unhandled Rejection:', reason));

const USE_PAIRING_CODE = true;
const RECONNECT_DELAY_MS = 3000;
const MAX_RAM_MB = 1800;
const WATCHDOG_INTERVAL_MS = 60000;

const FATAL_REASONS = {
    [DisconnectReason.badSession]: 'Session rusak, hapus folder auth dan restart.',
    [DisconnectReason.connectionReplaced]: 'Sesi digantikan oleh koneksi baru.',
    [DisconnectReason.loggedOut]: 'Bot di-logout. Hapus folder auth dan restart.',
};

const RECONNECT_REASONS = {
    [DisconnectReason.connectionClosed]: 'Koneksi ditutup, menyambung ulang...',
    [DisconnectReason.connectionLost]: 'Koneksi terputus, menyambung ulang...',
    [DisconnectReason.restartRequired]: 'Restart diperlukan, menyambung ulang...',
    [DisconnectReason.timedOut]: 'Koneksi timeout, menyambung ulang...',
};

let pairingNumber = null;
let handlerModule = null;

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
    }
    console.log(chalk.yellow('Meminta kode pairing...'));
    const code = await Ditss.requestPairingCode(pairingNumber);
    console.log(chalk.green(`\nKode pairing: ${code}\n`));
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
        await handleStatus(Ditss, mek);
        return;
    }

    if (isInternalMessage(mek.key)) return;
    if (!Ditss.public && !mek.key.fromMe && chatUpdate.type === 'notify') return;

    const m = await smsg(Ditss, mek, null);
    const handler = await getHandler();
    handler(Ditss, m, chatUpdate, null);
};

const handleConnectionClose = (Ditss, lastDisconnect) => {
    const reason = new Boom(lastDisconnect?.error)?.output?.statusCode;
    console.log(chalk.red(`Koneksi tertutup. Alasan: ${reason}`));

    if (FATAL_REASONS[reason]) {
        console.log(chalk.red(FATAL_REASONS[reason]));
        process.exit(1);
    }

    console.log(chalk.yellow(RECONNECT_REASONS[reason] || `Menyambung ulang... (alasan: ${reason})`));
    Ditss.ev.removeAllListeners();
    setTimeout(connectToWhatsApp, RECONNECT_DELAY_MS);
};

async function connectToWhatsApp() {
    const { version } = await fetchLatestBaileysVersion();
    const { state, saveCreds } = await useSQLiteAuthState('asuma_session', {
        dbDir: './database/sessions',
    });
    const logger = pino({ level: 'silent' });

    const Ditss = makeWASocket({
        version,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, logger),
        },
        logger,
        browser: Browsers.ubuntu('Chrome'),
    });

    await setupBot(Ditss, null);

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
            handleConnectionClose(Ditss, lastDisconnect);
        }

        if (connection === 'open') {
            console.log(chalk.green('✓ Asuma Bot terhubung ke WhatsApp'));
        }

        if (receivedPendingNotifications) {
            console.log(chalk.cyan('Semua notifikasi pending telah diterima.'));
        }
    });

    Ditss.ev.on('messages.upsert', async (chatUpdate) => {
        for (const mek of chatUpdate.messages) {
            try {
                await handleMessage(Ditss, mek, chatUpdate);
            } catch (error) {
                console.error(chalk.red('Error pesan:'), error);
            }
        }
    });

    Ditss.ev.on('creds.update', saveCreds);
}

setInterval(() => {
    const usedMB = process.memoryUsage().rss / 1024 / 1024;
    if (usedMB >= MAX_RAM_MB) {
        console.warn(`⚠️ [Watchdog] Auto-Restart dipicu: Penggunaan RAM mencengangkan (${usedMB.toFixed(2)} MB)`);
        process.exit(1);
    }
}, WATCHDOG_INTERVAL_MS);

connectToWhatsApp().catch((err) => console.error(chalk.red('Fatal error:'), err));
