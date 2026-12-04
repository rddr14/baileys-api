const { deleteSQLiteSession } = require('../sqliteAuthState');

const { BASE_DIR, sessions } = require('./state');

async function logout(sessionId) {
    if (sessions[sessionId] && sessions[sessionId].sock) {
        await sessions[sessionId].sock.logout();
        sessions[sessionId].connectionStatus = 'disconnected';
    }
}

async function resetSession(sessionId) {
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
        try { sess.sock.ev?.removeAllListeners(); } catch (_) {}
        try { sess.sock.ws?.close(); } catch (_) {}
    }
    if (sess?.authDb?.closeDb) {
        sess.authDb.closeDb();
    }

    deleteSQLiteSession(sessionId, BASE_DIR);
    delete sessions[sessionId];
}

let isShuttingDown = false;
function gracefulShutdown(signal) {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`Recebido ${signal}. Salvando stores e fechando bancos SQLite...`);
    for (const [id, sess] of Object.entries(sessions)) {
        try {
            if (sess.reconnectTimer) {
                clearTimeout(sess.reconnectTimer);
                sess.reconnectTimer = null;
            }
            if (sess.stableTimer) {
                clearTimeout(sess.stableTimer);
                sess.stableTimer = null;
            }
            if (sess.store?.flushSave) {
                sess.store.flushSave();
            }
            if (sess.authDb?.closeDb) {
                sess.authDb.closeDb();
            }
        } catch (err) {
            console.error(`[${id}] Erro ao fechar sessão no shutdown:`, err.message);
        }
    }
    process.exit(0);
}

process.once('SIGINT', () => gracefulShutdown('SIGINT'));
process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));

module.exports = {
    logout,
    resetSession,
    gracefulShutdown
};
