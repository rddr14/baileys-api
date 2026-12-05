'use strict';

/**
 * Helpers puros da fila de webhooks em memória (P1-2).
 *
 * Sem imports de domínio (apenas builtins) e sem estado — reexportados por
 * `src/whatsapp/webhookQueue.js`. Separados para manter cada arquivo <= 350 linhas.
 */

const DEFAULTS = Object.freeze({
    maxConcurrency: 8,
    maxQueueSize: 500,
    timeoutMs: 10000,
    maxRetries: 3,
    retryBaseMs: 1000,
    retryJitterRatio: 0.3,
    retryMaxDelayMs: 30000
});

function envInt(name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
    const raw = process.env[name];
    if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value)) return fallback;
    const int = Math.floor(value);
    if (int < min) return min;
    if (int > max) return max;
    return int;
}

/** Lê a configuração do ambiente a cada criação de fila (testável). */
function readEnvConfig() {
    return {
        maxConcurrency: envInt('WEBHOOK_MAX_CONCURRENCY', DEFAULTS.maxConcurrency, { min: 1 }),
        maxQueueSize: envInt('WEBHOOK_MAX_QUEUE_SIZE', DEFAULTS.maxQueueSize, { min: 1 }),
        timeoutMs: envInt('WEBHOOK_TIMEOUT_MS', DEFAULTS.timeoutMs, { min: 1 }),
        maxRetries: envInt('WEBHOOK_MAX_RETRIES', DEFAULTS.maxRetries, { min: 0 }),
        retryBaseMs: envInt('WEBHOOK_RETRY_BASE_MS', DEFAULTS.retryBaseMs, { min: 0 })
    };
}

/** Status HTTP transitórios (retentáveis): 408, 429 e 5xx. */
function isTransientStatus(status) {
    if (!Number.isFinite(status)) return false;
    if (status === 408 || status === 429) return true;
    return status >= 500 && status <= 599;
}

/** Códigos de rede transitórios (falha de conexão/DNS/timeout de socket). */
const TRANSIENT_NETWORK_CODES = new Set([
    'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'EHOSTUNREACH',
    'ENETUNREACH', 'ENETDOWN', 'EAI_AGAIN', 'EPIPE'
]);

/**
 * Classifica um erro de envio: `{ retryable, kind }`.
 * - Falha de rede e timeout (AbortError) → transitório (retry).
 * - HTTP 408/429/5xx → transitório (retry).
 * - Bloqueio SSRF (`code` iniciando em `SSRF_`) → permanente (sem retry).
 * - Demais 4xx e demais erros → permanente (sem retry).
 */
function classifyError(err) {
    if (!err) return { retryable: false, kind: 'permanent' };
    const code = typeof err.code === 'string' ? err.code : '';
    if (code.startsWith('SSRF_')) return { retryable: false, kind: 'ssrf' };
    if (err.name === 'AbortError' || code === 'ABORT_ERR') return { retryable: true, kind: 'timeout' };

    const status = err.response?.status ?? err.status;
    if (Number.isFinite(status)) {
        return isTransientStatus(status)
            ? { retryable: true, kind: 'http' }
            : { retryable: false, kind: 'http' };
    }
    if (TRANSIENT_NETWORK_CODES.has(code)) return { retryable: true, kind: 'network' };
    if (err.isAxiosError && !err.response) return { retryable: true, kind: 'network' };
    if (err.name === 'TypeError' && /fetch failed|network/i.test(err.message || '')) {
        return { retryable: true, kind: 'network' };
    }
    return { retryable: false, kind: 'permanent' };
}

/**
 * Backoff exponencial com jitter de 0-30% sobre o valor da tentativa, com teto
 * em `retryMaxDelayMs`. `attempt` começa em 1 (delay após a 1ª tentativa).
 */
function computeRetryDelay(attempt, { retryBaseMs, retryJitterRatio, retryMaxDelayMs }, random = Math.random) {
    const base = Math.max(0, retryBaseMs) * 2 ** Math.max(0, attempt - 1);
    const capped = Math.min(base, retryMaxDelayMs);
    const jitter = capped * Math.max(0, retryJitterRatio) * random();
    return Math.round(capped + jitter);
}

function abortError() {
    const error = new Error('Webhook attempt aborted (timeout)');
    error.name = 'AbortError';
    error.code = 'ABORT_ERR';
    return error;
}

function sanitizeMessage(err) {
    if (!err) return 'erro desconhecido';
    // Nunca vaza secrets/URLs: usa apenas a mensagem curta, sem stacktrace.
    const raw = typeof err === 'string' ? err : err.message;
    const msg = String(raw || 'erro desconhecido').replace(/\s+/g, ' ').trim();
    return msg.length > 200 ? `${msg.slice(0, 197)}...` : msg;
}

function createEmptyMetrics() {
    return {
        enqueued: 0,
        delivered: 0,
        failed: 0,
        retried: 0,
        dropped: 0,
        active: 0,
        queued: 0,
        lastDeliveryAt: null,
        lastErrorAt: null,
        lastError: null,
        lastLatencyMs: null
    };
}

function stripUndefined(obj) {
    const out = {};
    for (const [key, value] of Object.entries(obj)) {
        if (value !== undefined) out[key] = value;
    }
    return out;
}

module.exports = {
    DEFAULTS,
    readEnvConfig,
    isTransientStatus,
    classifyError,
    computeRetryDelay,
    abortError,
    sanitizeMessage,
    createEmptyMetrics,
    stripUndefined
};
