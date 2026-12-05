const axios = require('axios');
const { getWebhook, getWebhookSecret, buildWebhookHeaders } = require('./persistence');
const { assertSafeWebhookUrl } = require('../utils/ssrf');
const { createWebhookQueue } = require('./webhookQueue');
const { logger } = require('../utils/logger');

// P1-3: logs de webhook não expõem URL completa (pode conter token/segredo na
// query) nem o payload (PII). Mantém apenas origem + caminho, com query omitida.
function maskWebhookUrl(url) {
    try {
        const parsed = new URL(String(url));
        return `${parsed.origin}${parsed.pathname}`;
    } catch (_) {
        return '[invalid-url]';
    }
}

const WEBHOOK_TIMEOUT_MS = Number(process.env.WEBHOOK_TIMEOUT_MS) || 10000;
const WEBHOOK_MAX_REDIRECTS = 3; // >= 3 preserva o comportamento histórico (axios padrão = 5)

function isRedirect(status) {
    return status >= 300 && status < 400;
}

// POST com redirects manuais: cada destino é revalidado por `assertSafeWebhookUrl`
// (metadata sempre bloqueada; loopback/privados só com WEBHOOK_ALLOWED_HOSTS).
// `options.signal` (AbortSignal) permite que a fila aplique timeout por tentativa.
async function postWebhook(url, payload, headers, options = {}) {
    const signal = options.signal;
    let currentUrl = url;
    for (let hop = 0; hop <= WEBHOOK_MAX_REDIRECTS; hop++) {
        await assertSafeWebhookUrl(currentUrl);
        const response = await axios.post(currentUrl, payload, {
            timeout: WEBHOOK_TIMEOUT_MS,
            headers,
            maxRedirects: 0,
            validateStatus: () => true,
            signal
        });
        const location = response.headers?.location;
        if (!isRedirect(response.status) || !location || hop === WEBHOOK_MAX_REDIRECTS) {
            if (response.status >= 400) {
                const error = new Error(`HTTP ${response.status}`);
                error.response = response;
                throw error;
            }
            return response;
        }
        currentUrl = new URL(location, currentUrl).toString();
    }
    return null;
}

// Dispatcher real consumido pela fila: URL/headers já vêm prontos do item, então
// payload, headers, assinatura e anti-SSRF permanecem idênticos ao envio direto.
async function dispatchWebhookItem(item, signal) {
    await postWebhook(item.url, item.payload, item.headers, { signal });
}

// Fila única do processo: concorrência limitada, retry com backoff+jitter,
// timeout por tentativa e métricas em memória (P1-2).
const queue = createWebhookQueue({ dispatch: dispatchWebhookItem });

/**
 * Enfileira o webhook da sessão (assíncrono, sem bloquear o loop do Baileys).
 * Mantém payload, headers e assinatura originais; a validação anti-SSRF continua
 * em `postWebhook`. Resolve `true` se entregue, `false` em falha/descarte; nunca
 * rejeita — o envio segue em segundo plano mesmo após a resolução.
 */
async function sendWebhook(sessionId, event, data) {
    const url = getWebhook(sessionId);
    if (!url) return false;

    const secretInfo = getWebhookSecret(sessionId);
    const payload = JSON.stringify({ sessionId, event, data });
    const headers = { 'Content-Type': 'application/json', ...buildWebhookHeaders(secretInfo, payload) };

    const delivered = await new Promise((resolve) => {
        let settled = false;
        const resolveOnce = (value) => {
            if (settled) return;
            settled = true;
            resolve(value);
        };
        const res = queue.enqueue({
            sessionId,
            event,
            url,
            payload,
            headers,
            onSettled: (result) => resolveOnce(Boolean(result && result.delivered))
        });
        if (!res.ok) resolveOnce(false);
    });

    if (delivered) {
        logger.debug('webhook.delivered', { sessionId, event, target: maskWebhookUrl(url) });
    }
    return delivered;
}

function getWebhookMetrics(sessionId) {
    return queue.getMetrics(sessionId);
}

function resetWebhookMetrics(sessionId) {
    if (sessionId !== undefined && sessionId !== null) {
        return queue.forgetSession(sessionId);
    }
    queue.reset();
    return true;
}

// Encerra a fila no shutdown (P1-1): cancela retries (timers unref) e para de despachar.
function shutdownWebhookQueue() {
    return queue.stop();
}

// Limpa metrics/counters de uma sessão excluída definitivamente (evita leak).
function clearWebhookSession(sessionId) {
    return queue.forgetSession(sessionId);
}

module.exports = {
    sendWebhook,
    postWebhook,
    getWebhookMetrics,
    resetWebhookMetrics,
    shutdownWebhookQueue,
    clearWebhookSession
};
