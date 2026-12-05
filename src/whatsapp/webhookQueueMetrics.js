'use strict';

/**
 * Store de métricas em memória da fila de webhooks (P1-2).
 *
 * Mantém contadores globais e por `sessionId` (`enqueued`, `delivered`, `failed`,
 * `retried`, `dropped`), gauges (`active`/`queued`) e últimos eventos
 * (`lastDeliveryAt`, `lastErrorAt`, `lastError`, `lastLatencyMs`).
 *
 * `lastError` usa `sanitizeMessage` (mensagem curta, sem stacktrace/URLs/secrets).
 * Sem imports de domínio — pode ser consumido na P1-3 (observabilidade/healthcheck).
 */

const { createEmptyMetrics, sanitizeMessage } = require('./webhookQueueHelpers');

function createMetricsStore({ now = Date.now } = {}) {
    const global = createEmptyMetrics();
    const perSession = new Map(); // sessionId -> métricas (inclui `activeInFlight` interno)

    function metricsFor(sessionId) {
        const key = String(sessionId);
        let entry = perSession.get(key);
        if (!entry) {
            entry = createEmptyMetrics();
            entry.activeInFlight = 0;
            perSession.set(key, entry);
        }
        return entry;
    }

    function noteError(entry, err) {
        entry.lastErrorAt = now();
        entry.lastError = sanitizeMessage(err);
        global.lastErrorAt = entry.lastErrorAt;
        global.lastError = entry.lastError;
    }

    // Recalcula os gauges (`queued`/`active`) a partir do estado real da fila.
    // `items` é o array de itens pendentes; `activeOverride` (opcional) reflete o
    // total de envios em voo calculado pelo chamador.
    function refreshGauges(items) {
        for (const entry of perSession.values()) {
            entry.queued = 0;
        }
        for (const item of items) {
            const entry = perSession.get(item.sessionId);
            if (entry) entry.queued += 1;
        }
        let activeTotal = 0;
        for (const entry of perSession.values()) {
            entry.active = entry.activeInFlight || 0;
            activeTotal += entry.active;
        }
        global.queued = items.length;
        global.active = activeTotal;
        return activeTotal;
    }

    function recordEnqueued(sessionId) {
        const entry = metricsFor(sessionId);
        entry.enqueued += 1;
        global.enqueued += 1;
        return entry;
    }

    function recordDropped(sessionId, reason) {
        const entry = metricsFor(sessionId);
        entry.dropped += 1;
        global.dropped += 1;
        noteError(entry, reason);
        return entry;
    }

    function recordRetried(sessionId, error) {
        const entry = metricsFor(sessionId);
        entry.retried += 1;
        global.retried += 1;
        noteError(entry, error);
        return entry;
    }

    function recordDelivered(sessionId, startedAt) {
        const entry = metricsFor(sessionId);
        entry.delivered += 1;
        global.delivered += 1;
        const at = now();
        entry.lastDeliveryAt = at;
        entry.lastLatencyMs = Math.max(0, at - startedAt);
        global.lastDeliveryAt = at;
        global.lastLatencyMs = entry.lastLatencyMs;
        return entry;
    }

    function recordFailed(sessionId, error) {
        const entry = metricsFor(sessionId);
        entry.failed += 1;
        global.failed += 1;
        noteError(entry, error);
        return entry;
    }

    const publicEntry = (entry) => {
        const copy = { ...entry };
        delete copy.activeInFlight;
        return copy;
    };

    /**
     * Snapshot das métricas.
     * - Sem argumentos: `{ ...global, sessions: { [sessionId]: {...} } }`
     * - Com `sessionId`: `{ global, session }`.
     */
    function getMetrics(sessionId) {
        const snapshot = { ...global };
        if (sessionId !== undefined && sessionId !== null) {
            const entry = perSession.get(String(sessionId));
            return { global: snapshot, session: entry ? publicEntry(entry) : createEmptyMetrics() };
        }
        const sessionsMap = {};
        for (const [key, entry] of perSession.entries()) {
            sessionsMap[key] = publicEntry(entry);
        }
        return { ...snapshot, sessions: sessionsMap };
    }

    function forgetSession(sessionId) {
        return perSession.delete(String(sessionId));
    }

    function reset() {
        for (const key of Object.keys(global)) {
            if (typeof global[key] === 'number') global[key] = 0;
            else global[key] = null;
        }
        global.queued = 0;
        global.active = 0;
        perSession.clear();
    }

    return {
        metricsFor,
        noteError,
        refreshGauges,
        recordEnqueued,
        recordDropped,
        recordRetried,
        recordDelivered,
        recordFailed,
        getMetrics,
        forgetSession,
        reset
    };
}

module.exports = { createMetricsStore };
