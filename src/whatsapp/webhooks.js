const axios = require('axios');
const { getWebhook, getWebhookSecret, buildWebhookHeaders } = require('./persistence');
const { assertSafeWebhookUrl } = require('../utils/ssrf');

const WEBHOOK_TIMEOUT_MS = 10000;
const WEBHOOK_MAX_REDIRECTS = 3; // >= 3 preserva o comportamento histórico (axios padrão = 5)

function isRedirect(status) {
    return status >= 300 && status < 400;
}

// POST com redirects manuais: cada destino é revalidado por `assertSafeWebhookUrl`
// (metadata sempre bloqueada; loopback/privados só com WEBHOOK_ALLOWED_HOSTS).
async function postWebhook(url, payload, headers) {
    let currentUrl = url;
    for (let hop = 0; hop <= WEBHOOK_MAX_REDIRECTS; hop++) {
        await assertSafeWebhookUrl(currentUrl);
        const response = await axios.post(currentUrl, payload, {
            timeout: WEBHOOK_TIMEOUT_MS,
            headers,
            maxRedirects: 0,
            validateStatus: () => true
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

// Função auxiliar para disparar os Webhooks com timeout e retry automático
async function sendWebhook(sessionId, event, data) {
    const url = getWebhook(sessionId);
    if (!url) return;

    const secretInfo = getWebhookSecret(sessionId);
    const payload = JSON.stringify({ sessionId, event, data });
    const headers = { 'Content-Type': 'application/json', ...buildWebhookHeaders(secretInfo, payload) };

    const retryDelays = [1500, 3000];
    const maxAttempts = retryDelays.length + 1;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            await postWebhook(url, payload, headers);
            console.log(`[${sessionId}] Webhook disparado com sucesso (${event}) para ${url}`);
            return;
        } catch (e) {
            // URL bloqueada (SSRF) não deve ser reenviada: falha definitiva sem retry.
            const isSsrfBlocked = typeof e.code === 'string' && e.code.startsWith('SSRF_');
            const status = e.response?.status;
            const isRetryable = !isSsrfBlocked && (!e.response || status >= 500);
            if (attempt < maxAttempts && isRetryable) {
                const delayMs = retryDelays[attempt - 1];
                console.warn(`[${sessionId}] Falha ao enviar webhook (${event}) tentativa ${attempt}/${maxAttempts} para ${url}: ${e.message}. Tentando novamente em ${delayMs}ms...`);
                await new Promise((resolve) => setTimeout(resolve, delayMs));
            } else {
                console.error(`[${sessionId}] Falha ao enviar webhook para ${url}:`, e.message);
                return;
            }
        }
    }
}

module.exports = {
    sendWebhook,
    postWebhook
};
