const axios = require('axios');
const { getWebhook, getWebhookSecret, buildWebhookHeaders } = require('./persistence');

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
            await axios.post(url, payload, { timeout: 10000, headers });
            console.log(`[${sessionId}] Webhook disparado com sucesso (${event}) para ${url}`);
            return;
        } catch (e) {
            const status = e.response?.status;
            const isRetryable = !e.response || status >= 500;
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
    sendWebhook
};
