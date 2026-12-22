const {
    default: makeWASocket,
    fetchLatestWaWebVersion,
    makeCacheableSignalKeyStore
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const { useSQLiteAuthState, listSavedSessionIds } = require('../sqliteAuthState');
const { assertValidSessionId } = require('../utils/sessionId');

const {
    BASE_DIR,
    WA_VERSION_CACHE_TTL_MS,
    sessions,
    shouldIgnoreSocketJid,
    getCachedGroup,
    createGroupCache
} = require('./state');
const {
    getButtonSettings,
    getWebhook,
    getWebhookSecret
} = require('./persistence');
const { createStore, getMessageById } = require('./store');
const { createConnectionUpdateHandler } = require('./connectionHandler');
const { logger } = require('../utils/logger');

// Logger do Baileys: respeita `WA_LOG_LEVEL` (default `error`) e usa `redact`
// para não vazar credenciais/telefones em stack/objetos internos (P1-3).
const waLogger = pino({
    level: process.env.WA_LOG_LEVEL || 'error',
    redact: {
        paths: [
            '*.auth', '*.creds', '*.keys', '*.token', '*.secret',
            '*.jid', '*.remoteJid', '*.participant', '*.phone', '*.me'
        ],
        censor: '[REDACTED]'
    }
});

let cachedWaVersion = null;

/**
 * Versão Web do WhatsApp usada quando a consulta remota falha (rede restrita,
 * DNS de raw.githubusercontent.com bloqueado etc.). Sem este fallback o serviço
 * reconecta eternamente com uma versão obsoleta e o handshake volta 405
 * ("Connection Failure") em todas as sessões.
 */
const WA_VERSION_FALLBACK = [2, 3000, 1057616471];

/**
 * Busca e faz cache da versão Web mais recente aceita pelo WhatsApp.
 *
 * `fetchLatestWaWebVersion` consulta `web.whatsapp.com` (mesma origem do
 * handshake); `fetchLatestBaileysVersion` dependia do GitHub, inacessível neste
 * servidor. Em falha total usamos WA_VERSION_FALLBACK em vez de lançar erro.
 */
async function getCachedBaileysVersion() {
    if (cachedWaVersion && (Date.now() - cachedWaVersion.fetchedAt) < WA_VERSION_CACHE_TTL_MS) {
        return cachedWaVersion;
    }

    try {
        const { version, isLatest } = await fetchLatestWaWebVersion();
        cachedWaVersion = { version, isLatest, fetchedAt: Date.now() };
        return cachedWaVersion;
    } catch (err) {
        if (cachedWaVersion) {
            logger.warn('wa.version_cache_fallback', {
                error: err.message,
                version: cachedWaVersion.version.join('.')
            });
            return cachedWaVersion;
        }

        logger.warn('wa.version_hardcoded_fallback', {
            error: err.message,
            version: WA_VERSION_FALLBACK.join('.')
        });

        cachedWaVersion = { version: WA_VERSION_FALLBACK, isLatest: false, fetchedAt: Date.now() };
        return cachedWaVersion;
    }
}

/**
 * Workaround para Baileys 7.0.0-rc14 (issue #2858 / PRs #2866 e #2883).
 *
 * Desde o fim de 2026 o WhatsApp entrega statuses de contatos como stanza de topo
 * `<status ...>` (em vez de `<message from="status@broadcast">`). O Baileys rc14 não
 * registra handler para `CB:status`, então a stanza nunca é confirmada. Efeitos:
 *   - ~50 min após conectar, o servidor encerra o stream com
 *     `<stream:error><ack class="status" .../></stream:error>` -> badSession (500);
 *   - enquanto o status está pendente, o servidor RETÉM mensagens de entrada, ou seja,
 *     a sessão fica "aberta" mas para de receber (sintoma típico em contas pessoais).
 *
 * O ack simples (sem decodificar o status) é o mesmo caminho adotado pelo whatsmeow e
 * pelas correções upstream. Se a versão instalada do Baileys já tratar `CB:status`,
 * não registramos nada para evitar ack duplicado.
 */
function installStatusStanzaAck(sock, sessionId) {
    const ws = sock?.ws;
    if (!ws || typeof ws.on !== 'function') return;
    if (typeof sock.sendMessageAck !== 'function') return;
    if (ws.listenerCount('CB:status') > 0) return;

    ws.on('CB:status', (node) => {
        Promise.resolve()
            .then(() => sock.sendMessageAck(node))
            .catch((err) => {
                logger.error('wa.status_ack_failed', { sessionId, error: err?.message || String(err) });
            });
    });
    logger.info('wa.status_ack_workaround_active', { sessionId, issue: 'Baileys#2858' });
}

// Inicializa a conexão de uma sessão
async function connectToWhatsApp(sessionId, options = {}) {
    if (!sessionId) throw new Error('Session ID é obrigatório');
    // P0-1: rejeita identificadores inseguros antes de tocar em disco/socket.
    assertValidSessionId(sessionId);

    const isReconnect = Boolean(options?.isReconnect);
    const existing = sessions[sessionId];
    if (existing?.connectionStatus === 'connected') {
        return existing.sock;
    }
    if (existing?.isConnecting) {
        return existing.sock;
    }

    if (existing?.reconnectTimer) {
        clearTimeout(existing.reconnectTimer);
        existing.reconnectTimer = null;
    }
    if (existing?.stableTimer) {
        clearTimeout(existing.stableTimer);
        existing.stableTimer = null;
    }

    sessions[sessionId] = {
        sock: null,
        store: existing?.store || null,
        authDb: existing?.authDb || null,
        groupCache: existing?.groupCache || createGroupCache(),
        qrCodeUrl: null,
        connectionStatus: 'connecting',
        isConnecting: true,
        reconnectTimer: null,
        stableTimer: null,
        reconnectAttempts: isReconnect ? (existing?.reconnectAttempts || 0) : 0,
        lastDisconnectCode: existing?.lastDisconnectCode ?? null,
        lastDisconnectReason: existing?.lastDisconnectReason ?? null
    };

    try {
        if (existing?.store?.flushSave) {
            existing.store.flushSave();
        }
        if (existing?.sock) {
            try { existing.sock.ev?.removeAllListeners(); } catch (_) {}
            try { existing.sock.ws?.close(); } catch (_) {}
        }
        if (existing?.authDb?.closeDb) {
            existing.authDb.closeDb();
        }

        const authDb = await useSQLiteAuthState(sessionId, BASE_DIR);
        const { state, saveCreds } = authDb;
        const { version, isLatest } = await getCachedBaileysVersion();

        logger.info('wa.version', { sessionId, version: version.join('.'), isLatest });

        const store = createStore(sessionId, authDb);
        sessions[sessionId].authDb = authDb;
        sessions[sessionId].store = store;

        const sock = makeWASocket({
            version,
            logger: waLogger,
            printQRInTerminal: false,
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, waLogger)
            },
            syncFullHistory: false,
            markOnlineOnConnect: false,
            connectTimeoutMs: 30000,
            keepAliveIntervalMs: 30000,
            retryRequestDelayMs: 350,
            maxMsgRetryCount: 4,
            browser: ['Baileys API (Ubuntu)', 'Chrome', '10.0'],
            shouldIgnoreJid: (jid) => shouldIgnoreSocketJid(jid),
            cachedGroupMetadata: async (jid) => getCachedGroup(sessionId, jid),
            getMessage: async (key) => {
                const currentStore = sessions[sessionId]?.store;
                if (!currentStore || !key?.remoteJid || !key?.id) return undefined;
                const found = getMessageById(currentStore, key.remoteJid, key.id);
                return found?.message || undefined;
            }
        });

        sessions[sessionId].sock = sock;
        installStatusStanzaAck(sock, sessionId);
        store.bind(sock.ev);

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('connection.update', createConnectionUpdateHandler(sessionId, sock));

        return sock;
    } catch (error) {
        if (sessions[sessionId]) {
            sessions[sessionId].isConnecting = false;
            sessions[sessionId].connectionStatus = 'disconnected';
        }
        throw error;
    }
}

function getSocket(sessionId) {
    if (!sessions[sessionId] || !sessions[sessionId].sock) {
        throw new Error(`Sessão ${sessionId} não iniciada`);
    }
    return sessions[sessionId].sock;
}

function getStatus(sessionId) {
    if (!sessions[sessionId]) return 'not_found';
    return sessions[sessionId].connectionStatus;
}

function getQrCode(sessionId) {
    if (!sessions[sessionId]) return null;
    return sessions[sessionId].qrCodeUrl;
}

function getStore(sessionId) {
    if (!sessions[sessionId]) return null;
    return sessions[sessionId].store;
}

function getSavedSessionIds() {
    return listSavedSessionIds(BASE_DIR);
}

function getAllSessions() {
    const list = [];

    const knownSessions = new Set([
        ...Object.keys(sessions),
        ...getSavedSessionIds()
    ]);

    for (const id of knownSessions) {
        const sess = sessions[id];
        const creds = sess?.sock?.authState?.creds;
        const me = creds?.me;
        const btnSettings = getButtonSettings(id);

        list.push({
            sessionId: id,
            status: sess ? sess.connectionStatus : 'offline',
            name: me?.name || null,
            phone: me?.id ? me.id.split(':')[0].split('@')[0] : null,
            platform: creds?.platform || null,
            // P0-1: nunca serializa o secret do webhook; expõe apenas a URL e o booleano.
            webhookUrl: getWebhook(id),
            hasSecret: Boolean(getWebhookSecret(id)?.secret),
            buttonMode: btnSettings.mode,
            reconnectAttempts: sess?.reconnectAttempts || 0,
            lastDisconnectReason: sess?.lastDisconnectReason || null
        });
    }
    return list;
}

module.exports = {
    connectToWhatsApp,
    getCachedBaileysVersion,
    installStatusStanzaAck,
    getSocket,
    getStatus,
    getQrCode,
    getStore,
    getSavedSessionIds,
    getAllSessions
};
