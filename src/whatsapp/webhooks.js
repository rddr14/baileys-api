const axios = require('axios');
const { getWebhook, getWebhookSecret, buildWebhookHeaders } = require('./persistence');
const { assertSafeWebhookUrl } = require('../utils/ssrf');
const { createWebhookQueue } = require('./webhookQueue');
const { createWebhookOutbox } = require('./webhookOutbox');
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

// Outbox persistente (P3-3D): só grava em SQLite quando WEBHOOK_OUTBOX_ENABLED=true.
// Desabilitado (default) → record()/markAttempt()/moveToDlq() são no-ops e o
// comportamento é idêntico à fila em memória da P1-2.
const outbox = createWebhookOutbox({ logger });

// Fila única do processo: concorrência limitada, retry com backoff+jitter,
// timeout por tentativa e métricas em memória (P1-2).
const queue = createWebhookQueue({ dispatch: dispatchWebhookItem });

/**
 * Constrói o item de fila já associado ao outbox. Garante que:
 * - cada tentativa falha incrementa `attempts` no SQLite;
 * - entrega confirmada remove o evento (`markDelivered`);
 * - ao esgotar as tentativas (retries) ou em falha permanente após persistido,
 *   o evento vai para a DLQ (`moveToDlq`) em vez de sumir.
 * Quando o outbox está desabilitado os métodos são no-ops.
 */
function buildQueueItem(base) {
    const outboxId = outbox.record({
        sessionId: base.sessionId,
        event: base.event,
        url: base.url,
        payload: base.payload,
        headers: base.headers
    });
    const item = { ...base, outboxId };
    if (outboxId) {
        item.onAttemptFailed = (error) => outbox.markAttempt(outboxId, error);
    }
    return item;
}

/**
 * Aplica o resultado final de um item persistido ao outbox. Chamado pelo
 * `onSettled` global da fila. Itens não persistidos (`outboxId` ausente) são
 * ignorados. Nunca lança.
 */
function settleOutbox(item, result) {
    if (!item || !item.outboxId) return;
    try {
        if (result && result.delivered) {
            outbox.markDelivered(item.outboxId);
            return;
        }
        // Falha definitiva: esgotou retries ou erro permanente. O contador de
        // tentativas já foi incrementado por `onAttemptFailed`; move para DLQ.
        outbox.moveToDlq(item.outboxId, result && result.error ? 'retries_exhausted' : 'failed');
    } catch (err) {
        logger.error('webhook.outbox_settle_failed', { error: err.message });
    }
}

queue.onSettled = (item, result) => settleOutbox(item, result);

/**
 * Reenfileira eventos pendentes persistidos (via restart). Idempotente em
 * relação ao outbox: cada item carrega seu `outboxId` e é reconciliado no
 * settle. Itens com `attempts` >= `maxAttempts` vão direto para a DLQ.
 * Retorna o número de eventos reenfileirados.
 */
function replayOutbox() {
    if (!outbox.enabled) return 0;
    const pending = outbox.loadPending();
    let replayed = 0;
    for (const row of pending) {
        if (Number(row.attempts) >= outbox.maxAttempts) {
            outbox.moveToDlq(row.outboxId, 'retries_exhausted');
            continue;
        }
        const item = {
            sessionId: row.sessionId,
            event: row.event,
            url: row.url,
            payload: row.payload,
            headers: row.headers,
            outboxId: row.outboxId,
            onAttemptFailed: (error) => outbox.markAttempt(row.outboxId, error)
        };
        const res = queue.enqueue(item);
        if (res.ok) replayed += 1;
        else outbox.moveToDlq(row.outboxId, res.reason || 'enqueue_failed');
    }
    return replayed;
}

/**
 * Enfileira o webhook da sessão (assíncrono, sem bloquear o loop do Baileys).
 * Mantém payload, headers e assinatura originais; a validação anti-SSRF continua
 * em `postWebhook`. Quando o outbox está ligado, o evento é persistido ANTES do
 * enfileiramento e removido somente após entrega confirmada. Resolve `true` se
 * entregue, `false` em falha/descarte; nunca rejeita.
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
        const item = buildQueueItem({
            sessionId,
            event,
            url,
            payload,
            headers,
            onSettled: (result) => resolveOnce(Boolean(result && result.delivered))
        });
        const res = queue.enqueue(item);
        if (!res.ok) {
            // Não entrou na fila (fila cheia/parada): remove do outbox para não
            // reprocessar indefinidamente em restarts futuros.
            if (item.outboxId) outbox.markDelivered(item.outboxId);
            resolveOnce(false);
        }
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

// Encerra a fila no shutdown (P1-1): cancela retries (timers unref) e para de
// despachar. P3-3D: após parar a fila, faz checkpoint+close do outbox SQLite
// (WAL). Idempotente; sem outbox habilitado é no-op.
function shutdownWebhookQueue() {
    const result = queue.stop();
    try { outbox.close(); } catch (err) {
        logger.error('webhook.outbox_close_failed', { error: err.message });
    }
    return result;
}

// Limpa metrics/counters de uma sessão excluída definitivamente (evita leak).
// P3-3D: também remove eventos pendentes/DLQ do outbox da sessão.
function clearWebhookSession(sessionId) {
    try { outbox.forgetSession(sessionId); } catch (_) {}
    return queue.forgetSession(sessionId);
}

module.exports = {
    sendWebhook,
    postWebhook,
    getWebhookMetrics,
    resetWebhookMetrics,
    shutdownWebhookQueue,
    clearWebhookSession,
    replayOutbox
};
