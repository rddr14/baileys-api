const { deleteSQLiteSession } = require('../sqliteAuthState');
const { resetSessionData } = require('./persistence');
const { createGracefulShutdown } = require('../http/shutdown');
const { assertValidSessionId } = require('../utils/sessionId');
const { shutdownWebhookQueue, clearWebhookSession } = require('./webhooks');
const { clearOnWhatsAppCache } = require('../utils/onWhatsAppCache');
const { logger } = require('../utils/logger');

const { BASE_DIR, sessions, clearSessionDeliveryState, stopMemoryCacheSweep } = require('./state');

// P1-1: flag de desligamento consultada pelo connectionHandler para NÃO agendar
// reconexões. Exposto como getter para refletir sempre o valor atual.
let isShuttingDown = false;

function isSessionShuttingDown() {
    return isShuttingDown;
}

async function logout(sessionId) {
    if (sessions[sessionId] && sessions[sessionId].sock) {
        await sessions[sessionId].sock.logout();
        sessions[sessionId].connectionStatus = 'disconnected';
    }
}

/**
 * Encerra socket e conexão SQLite de uma sessão, sem tocar em dados persistidos
 * (webhooks/settings/labels). Usado tanto por reset quanto por delete.
 */
async function closeSessionResources(sessionId) {
    const sess = sessions[sessionId];
    if (sess?.reconnectTimer) {
        clearTimeout(sess.reconnectTimer);
        sess.reconnectTimer = null;
    }
    if (sess?.stableTimer) {
        clearTimeout(sess.stableTimer);
        sess.stableTimer = null;
    }
    if (sess?.store?.flushSave) {
        sess.store.flushSave();
    }

    try {
        await logout(sessionId);
    } catch (_) {}

    if (sess?.sock) {
        // P2-2: descarta o cache de `onWhatsApp` do socket encerrado.
        try { clearOnWhatsAppCache(sess.sock); } catch (_) {}
        try { sess.sock.ev?.removeAllListeners(); } catch (_) {}
        try { sess.sock.ws?.close(); } catch (_) {}
    }
    if (sess?.authDb?.close) {
        sess.authDb.close();
    } else if (sess?.authDb?.closeDb) {
        sess.authDb.closeDb();
    }
    delete sessions[sessionId];
}

/**
 * Remove resíduos da sessão nos mapas em memória (P1-3): ACKs/entregas
 * pendentes, métricas da fila de webhooks, tokens SSE pendentes e caches de
 * grupo. Nunca lança (best-effort).
 */
function clearSessionMemoryState(sessionId) {
    try { clearSessionDeliveryState(sessionId); } catch (_) {}
    try { clearWebhookSession(sessionId); } catch (_) {}
    try {
        const { clearSseTokensMatching } = require('../http/sseTokens');
        clearSseTokensMatching((token) => token.startsWith(`${sessionId}.`));
    } catch (_) {}
}

/**
 * Reset (ex.: `loggedOut` / 401): fecha socket + SQLite e apaga SOMENTE o SQLite
 * de auth (.db, -wal, -shm) e o estado em memória. PRESERVA webhooks.json,
 * session_settings.json e labels_<sessionId>.json para o próximo QR.
 */
async function resetSession(sessionId) {
    assertValidSessionId(sessionId);
    await closeSessionResources(sessionId);
    deleteSQLiteSession(sessionId, BASE_DIR);
    clearSessionMemoryState(sessionId);
}

/**
 * Exclusão definitiva: reset acima + remoção dos dados da sessão em
 * webhooks.json, session_settings.json e labels_<sessionId>.json.
 */
async function deleteSession(sessionId) {
    assertValidSessionId(sessionId);
    await closeSessionResources(sessionId);
    deleteSQLiteSession(sessionId, BASE_DIR);
    try {
        // P1-3: aguarda as gravações/remoções serializadas (webhooks/settings/labels)
        // concluírem, sem recriar arquivos já removidos.
        await resetSessionData(sessionId);
    } catch (err) {
        logger.error('session.delete_data_failed', { sessionId, error: err.message });
    }
    // P1-3: limpa resíduos em memória da sessão (ACKs, métricas, tokens SSE).
    clearSessionMemoryState(sessionId);
}

// Shutdown gracioso testável (lógica em src/http/shutdown.js; aqui só o wiring).
// Estado único e idempotente: server.js pode substituir o handler (para incluir o
// servidor HTTP e o GC de uploads) via `setShutdownHandler`.
let shutdownHandler = null;
let shuttingDown = false;

function gracefulShutdown(signal) {
    if (shuttingDown) return Promise.resolve();
    shuttingDown = true;
    isShuttingDown = true;
    if (typeof shutdownHandler === 'function') return shutdownHandler(signal);
    process.exit(0);
    return Promise.resolve();
}

function setShutdownHandler(handler) {
    if (typeof handler === 'function') shutdownHandler = handler;
}

// Handler padrão (sem servidor HTTP): fecha sessões/SQLite, para a fila de
// webhooks e sai.
shutdownHandler = createGracefulShutdown({
    sessions,
    stopTimers: [() => { stopMemoryCacheSweep(); }],
    stopWebhookQueue: shutdownWebhookQueue
});

process.once('SIGINT', () => gracefulShutdown('SIGINT'));
process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));

module.exports = {
    logout,
    resetSession,
    deleteSession,
    gracefulShutdown,
    setShutdownHandler,
    isSessionShuttingDown,
    get isShuttingDown() { return isShuttingDown; }
};
