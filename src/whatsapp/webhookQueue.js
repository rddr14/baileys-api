'use strict';

/**
 * Fila de webhooks em memória (P1-2).
 *
 * Objetivo: desacoplar o loop de eventos do Baileys do envio HTTP de webhooks,
 * impondo concorrência limitada, timeout por tentativa, retry com backoff
 * exponencial + jitter (apenas para erros transitórios) e métricas em memória.
 *
 * Design:
 * - A fila vive em memória (sem DLQ em SQLite nesta fase).
 * - A função de envio real (`dispatch`) é injetada: a camada de domínio
 *   (`src/whatsapp/webhooks.js`) fornece URL/headers já prontos, sem alterar
 *   payload, headers, assinatura ou validação anti-SSRF.
 * - `stop()` encerra timers de retry pendentes (todos com `.unref()`), para de
 *   despachar novos itens e é idempotente (integra com o shutdown da P1-1).
 * - Sem imports de domínio (apenas builtins), evitando ciclos.
 *
 * Helpers puros em `webhookQueueHelpers.js`; métricas em `webhookQueueMetrics.js`.
 *
 * Variáveis de ambiente (com defaults seguros):
 * - `WEBHOOK_MAX_CONCURRENCY` (8)   envios simultâneos.
 * - `WEBHOOK_MAX_QUEUE_SIZE` (500)  itens pendentes em memória (inclui retries com backoff).
 * - `WEBHOOK_TIMEOUT_MS` (10000)    timeout por tentativa (AbortController).
 * - `WEBHOOK_MAX_RETRIES` (3)       tentativas adicionais após a inicial.
 * - `WEBHOOK_RETRY_BASE_MS` (1000)  base do backoff exponencial + jitter.
 */

const {
    DEFAULTS,
    readEnvConfig,
    isTransientStatus,
    classifyError,
    computeRetryDelay,
    abortError,
    sanitizeMessage,
    stripUndefined
} = require('./webhookQueueHelpers');
const { createMetricsStore } = require('./webhookQueueMetrics');
const { logger: defaultLogger } = require('../utils/logger');

/**
 * @param {object} [options] overrides sobre env/defaults (útil em testes).
 * @param {(item: object, signal: AbortSignal) => Promise<any>} [options.dispatch]
 *   Envio real de um item. Recebe o item e um `AbortSignal` disparado no timeout
 *   da tentativa. Deve rejeitar com erro contendo `response.status` (HTTP) e/ou
 *   `code` (rede/SSRF/abort).
 */
function createWebhookQueue(options = {}) {
    const config = { ...DEFAULTS, ...readEnvConfig(), ...stripUndefined(options) };
    const maxConcurrency = Math.max(1, Math.floor(config.maxConcurrency) || DEFAULTS.maxConcurrency);
    const maxQueueSize = Math.max(1, Math.floor(config.maxQueueSize) || DEFAULTS.maxQueueSize);
    const retryMaxDelayMs = Number(config.retryMaxDelayMs) || DEFAULTS.retryMaxDelayMs;
    const retryJitterRatio = Number.isFinite(config.retryJitterRatio)
        ? Math.max(0, config.retryJitterRatio)
        : DEFAULTS.retryJitterRatio;

    const dispatch = typeof config.dispatch === 'function' ? config.dispatch : null;
    const now = typeof config.now === 'function' ? config.now : Date.now;
    const random = typeof config.random === 'function' ? config.random : Math.random;
    const setTimer = typeof config.setTimer === 'function'
        ? config.setTimer
        : (fn, ms) => {
            const handle = setTimeout(fn, ms);
            if (handle && typeof handle.unref === 'function') handle.unref();
            return handle;
        };
    const clearTimer = typeof config.clearTimer === 'function' ? config.clearTimer : clearTimeout;
    const onDropped = typeof config.onDropped === 'function' ? config.onDropped : null;
    let onSettled = typeof config.onSettled === 'function' ? config.onSettled : null;
    const logger = config.logger || defaultLogger;

    const metrics = createMetricsStore({ now });
    const queue = [];          // itens aguardando envio
    const timers = new Set();  // timers de timeout de tentativa + retry (todos unref)

    let active = 0;            // envios em voo agora (global)
    let stopped = false;

    function refreshGauges() {
        active = metrics.refreshGauges(queue);
    }

    function dropItem(item, reason) {
        metrics.recordDropped(item.sessionId, reason);
        const info = { sessionId: item.sessionId, event: item.event, reason };
        try {
            if (onDropped) onDropped(info);
            if (logger && typeof logger.warn === 'function') {
                logger.warn(`[${item.sessionId}] Webhook descartado (fila cheia): ${item.event}`, { reason });
            }
        } catch (_) {}
        return info;
    }

    function scheduleDispatch() {
        active = metrics.refreshGauges(queue);
        while (!stopped && active < maxConcurrency && queue.length > 0) {
            runItem(queue.shift());
            active = metrics.refreshGauges(queue);
        }
        refreshGauges();
    }

    function finishItem(item, startedAt, outcome) {
        const entry = metrics.metricsFor(item.sessionId);
        entry.activeInFlight = Math.max(0, (entry.activeInFlight || 0) - 1);
        if (outcome.delivered) {
            metrics.recordDelivered(item.sessionId, startedAt);
        } else {
            metrics.recordFailed(item.sessionId, outcome.error);
        }
        const result = { delivered: Boolean(outcome.delivered), error: outcome.error };
        if (onSettled) { try { onSettled(item, result); } catch (_) {} }
        if (typeof item.onSettled === 'function') { try { item.onSettled(result); } catch (_) {} }
        scheduleDispatch();
    }

    // Executa UMA tentativa com timeout (AbortController) e decide retentar/entregar/falhar.
    function attempt(item, attemptNo, startedAt) {
        if (stopped) {
            const entry = metrics.metricsFor(item.sessionId);
            entry.activeInFlight = Math.max(0, (entry.activeInFlight || 0) - 1);
            refreshGauges();
            return;
        }

        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const timeoutHandle = setTimer(() => {
            timers.delete(timeoutHandle);
            if (controller) controller.abort();
        }, config.timeoutMs);
        timers.add(timeoutHandle);

        let settled = false;
        new Promise((resolve) => {
            resolve(dispatch(item, controller ? controller.signal : undefined));
        })
            .then(
                () => ({ delivered: true }),
                (error) => ({ delivered: false, error: error || abortError() })
            )
            .then((result) => {
                if (settled) return;
                settled = true;
                timers.delete(timeoutHandle);
                clearTimer(timeoutHandle);

                const aborted = Boolean(controller?.signal?.aborted);
                let outcome = result;
                // Timeout: abortamos a tentativa; considera falha por timeout (retentável).
                if (aborted) outcome = { delivered: false, error: abortError() };

                // P3-3D: notifica a tentativa falha (outbox incrementa attempts).
                if (!outcome.delivered && typeof item.onAttemptFailed === 'function') {
                    try { item.onAttemptFailed(outcome.error); } catch (_) {}
                }

                const classified = outcome.delivered ? { retryable: false } : classifyError(outcome.error);
                const canRetry = !stopped && !outcome.delivered && classified.retryable && attemptNo <= config.maxRetries;

                if (!canRetry) {
                    finishItem(item, startedAt, outcome);
                    return;
                }

                metrics.recordRetried(item.sessionId, outcome.error);
                const delayMs = computeRetryDelay(attemptNo, {
                    retryBaseMs: config.retryBaseMs,
                    retryJitterRatio,
                    retryMaxDelayMs
                }, random);
                if (logger && typeof logger.warn === 'function') {
                    logger.warn(`[${item.sessionId}] Retentando webhook (${item.event})`, {
                        attempt: attemptNo,
                        maxRetries: config.maxRetries,
                        delayMs,
                        error: sanitizeMessage(outcome.error)
                    });
                }
                const retryTimer = setTimer(() => {
                    timers.delete(retryTimer);
                    if (stopped) {
                        finishItem(item, startedAt, outcome);
                        return;
                    }
                    attempt(item, attemptNo + 1, startedAt);
                }, delayMs);
                timers.add(retryTimer);
            })
            .catch((fatal) => {
                if (settled) return;
                settled = true;
                timers.delete(timeoutHandle);
                clearTimer(timeoutHandle);
                finishItem(item, startedAt, { delivered: false, error: fatal });
            });
    }

    function runItem(item) {
        const entry = metrics.metricsFor(item.sessionId);
        entry.activeInFlight = (entry.activeInFlight || 0) + 1;
        attempt(item, 1, now());
    }

    /**
     * Enfileira um webhook. Nunca lança: retorna `{ ok, dropped?, reason? }`.
     * Itens excedentes (quando `queue.length >= maxQueueSize`) são DESCARTADOS e
     * contabilizados em `dropped` (evita OOM quando o destino está fora do ar).
     */
    function enqueue(item) {
        if (!item || typeof dispatch !== 'function') {
            return { ok: false, dropped: true, reason: 'invalid' };
        }
        const normalized = { ...item, sessionId: String(item.sessionId) };

        // Após o shutdown a fila não aceita novos itens (sem enfileirar/despachar).
        if (stopped) return { ok: false, dropped: true, reason: 'stopped' };

        if (queue.length >= maxQueueSize) {
            const info = dropItem(normalized, 'queue_limit_exceeded');
            refreshGauges();
            return { ok: false, dropped: true, reason: info.reason };
        }

        metrics.recordEnqueued(normalized.sessionId);
        queue.push(normalized);
        refreshGauges();
        scheduleDispatch();
        return { ok: true };
    }

    /** Encerra: cancela retries pendentes, limpa a fila e para de despachar. Idempotente. */
    function stop() {
        if (stopped) return { stopped: true, canceled: 0 };
        stopped = true;
        let canceled = 0;
        for (const timer of Array.from(timers)) {
            try { clearTimer(timer); } catch (_) {}
            canceled += 1;
        }
        timers.clear();
        // Itens ainda na fila: resolve o callback como não entregue (sem retry).
        for (const item of queue) {
            if (typeof item.onSettled === 'function') {
                try { item.onSettled({ delivered: false, error: new Error('fila encerrada') }); } catch (_) {}
            }
        }
        canceled += queue.length;
        queue.length = 0;
        refreshGauges();
        return { stopped: true, canceled };
    }

    function getMetrics(sessionId) {
        refreshGauges();
        return metrics.getMetrics(sessionId);
    }

    /** Limpa o estado de métricas de uma sessão (ex.: `deleteSession`). */
    function forgetSession(sessionId) {
        return metrics.forgetSession(sessionId);
    }

    /** Zera TODAS as métricas e a fila (uso em testes/observabilidade). */
    function reset() {
        stop();
        metrics.reset();
        active = 0;
        stopped = false;
        refreshGauges();
    }

    return {
        enqueue,
        stop,
        getMetrics,
        forgetSession,
        reset,
        set onSettled(fn) { onSettled = typeof fn === 'function' ? fn : null; },
        get onSettled() { return onSettled; },
        get config() {
            return {
                maxConcurrency,
                maxQueueSize,
                timeoutMs: config.timeoutMs,
                maxRetries: config.maxRetries,
                retryBaseMs: config.retryBaseMs,
                retryMaxDelayMs,
                retryJitterRatio
            };
        },
        get pending() { return queue.length; },
        get activeCount() { return active; },
        get pendingTimers() { return timers.size; },
        get stopped() { return stopped; }
    };
}

module.exports = {
    DEFAULTS,
    createWebhookQueue,
    computeRetryDelay,
    classifyError,
    isTransientStatus,
    readEnvConfig
};
