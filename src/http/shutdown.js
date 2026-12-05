'use strict';

/**
 * Shutdown gracioso testável (P1-1).
 *
 * `createGracefulShutdown({ ...deps })` devolve uma função idempotente que:
 *   1. marca `isShuttingDown = true`;
 *   2. para timers de background (GC de uploads), timers de reconexão/ACK e a
 *      fila de webhooks (P1-2: cancela retries pendentes e para de despachar);
 *   3. encerra conexões SSE ativas;
 *   4. para de aceitar HTTP (`server.close()`);
 *   5. fecha sockets Baileys SEM disparar reset/reconexão;
 *   6. checkpoint + close em todos os SQLites de auth e no globalDirectory;
 *   7. arma timeout de segurança (`unref`) que força `exit(1)`; conclui com `exit(0)`.
 *
 * Nenhuma dependência de `process.exit` na lógica: o encerramento do processo é
 * injetado (`exit`, padrão `process.exit`). Todas as dependências são injetáveis.
 * Sem imports de `whatsapp/*`/`routes/*` (evita ciclos; o chamador injeta).
 */

const { closeAllSseClients } = require('./sseClients');
const globalDirectory = require('../globalDirectory');
const { logger } = require('../utils/logger');

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10000;

function noop() {}

// P1-3: log estruturado padrão do shutdown (campo `msg` único, sem secrets).
function defaultShutdownLog(msg, meta) {
    logger.info(`[shutdown] ${msg}`, meta);
}

function closeServer(server, log) {
    return new Promise((resolve) => {
        if (!server || typeof server.close !== 'function') return resolve();
        try {
            server.close(() => resolve());
        } catch (err) {
            log(`Falha ao fechar o servidor HTTP: ${err.message}`);
            return resolve();
        }
        // Rede de segurança: destrói conexões keep-alive restantes que não são SSE.
        try {
            if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
        } catch (_) {}
    });
}

function closeSocketQuietly(sess) {
    try { sess.sock.ev?.removeAllListeners(); } catch (_) {}
    try { sess.sock.ws?.close(); } catch (_) {}
    try { sess.sock.end?.(undefined); } catch (_) {}
}

function createGracefulShutdown(options = {}) {
    const {
        sessions = {},
        closeAllClients = closeAllSseClients,
        closeGlobalDirectory = () => globalDirectory.closeGlobalDirectory(),
        onStart = noop,
        getServer = () => null,
        stopTimers = [],
        stopWebhookQueue = null,
        log = (msg) => defaultShutdownLog(msg),
        exit = (code) => process.exit(code),
        setTimer = (fn, ms) => setTimeout(fn, ms),
        timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS,
        onForceExit = noop
    } = options;

    let isShuttingDown = false;
    let running = null;

    async function run(signal) {
        log(`Recebido ${signal}. Salvando stores e fechando conexões...`);

        // 2. timers de background
        for (const stop of stopTimers) {
            try { stop(); } catch (_) {}
        }

        // 2b. fila de webhooks (P1-2): cancela retries pendentes (timers unref)
        // e para de despachar novos envios (fila em memória é descartada).
        if (stopWebhookQueue) {
            try { stopWebhookQueue(); } catch (_) {}
        }

        // 2/5. timers e sockets de cada sessão (sem disparar reconexão/reset)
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
                if (sess.sock) closeSocketQuietly(sess);
                if (sess.authDb?.close) {
                    sess.authDb.close();
                } else if (sess.authDb?.closeDb) {
                    sess.authDb.closeDb();
                }
            } catch (err) {
                log(`[${id}] Erro ao fechar sessão no shutdown: ${err.message}`);
            }
        }

        // 3. SSE
        try { closeAllClients(); } catch (_) {}

        // 4. HTTP
        await closeServer(getServer(), log);

        // 6. globalDirectory
        try { closeGlobalDirectory(); } catch (err) {
            log(`Erro ao fechar globalDirectory: ${err.message}`);
        }

        // 7. saída
        if (typeof exit === 'function') exit(0);
        return { ok: true };
    }

    return function gracefulShutdown(signal) {
        if (isShuttingDown) return running;
        isShuttingDown = true;
        try { onStart(signal); } catch (_) {}

        // 7. timeout de segurança (unref: não mantém o processo vivo à toa)
        if (Number(timeoutMs) > 0) {
            const safety = setTimer(() => {
                log(`Shutdown excedeu ${timeoutMs}ms; forçando encerramento.`);
                try { onForceExit(); } catch (_) {}
                if (typeof exit === 'function') exit(1);
            }, timeoutMs);
            if (safety && typeof safety.unref === 'function') safety.unref();
        }

        running = run(signal).catch((err) => {
            log(`Erro inesperado no shutdown: ${err?.message || err}`);
            if (typeof exit === 'function') exit(1);
        });
        return running;
    };
}

module.exports = {
    DEFAULT_SHUTDOWN_TIMEOUT_MS,
    createGracefulShutdown
};
