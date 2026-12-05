const { pendingDeliveryAcks, deliveredMessageIds, DELIVERED_MESSAGE_IDS_TTL_MS } = require('./state');

// `deliveredMessageIds` é um Map LIMITADO (cap + TTL de 2 min por entrada) da
// P1-3, com API de Map (`set`/`has`/`delete`/`size`/`sweep`). Cada entrada guarda
// `{ at, ttlMs }`; o TTL substitui o antigo `setTimeout` por mensagem (que criava
// um timer por ACK) — a expiração é aplicada na leitura (`get`/`has`) e por um
// timer ÚNICO de varredura (`startMemoryCacheSweep` em `state.js`, encerrado no
// shutdown). A API pública (`markMessageDelivered`/`waitForDeliveryAck`) não muda.

function markMessageDelivered(sessionId, messageId) {
    if (!messageId) return;
    const key = `${sessionId}:${messageId}`;
    deliveredMessageIds.set(key, true, DELIVERED_MESSAGE_IDS_TTL_MS);

    if (pendingDeliveryAcks.has(key)) {
        const resolveFn = pendingDeliveryAcks.get(key);
        pendingDeliveryAcks.delete(key);
        resolveFn(true);
    }
}

/**
 * Aguarda até que o WhatsApp confirme a entrega no aparelho (status >= 3 ou receipt)
 * Retorna true se entregue dentro do timeout, ou false se expirou (possível bloqueio silencioso)
 */
function waitForDeliveryAck(sessionId, messageId, timeoutMs = 12000) {
    const key = `${sessionId}:${messageId}`;
    if (deliveredMessageIds.has(key)) {
        return Promise.resolve(true);
    }

    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            if (pendingDeliveryAcks.has(key)) {
                pendingDeliveryAcks.delete(key);
                resolve(false);
            }
        }, timeoutMs);

        pendingDeliveryAcks.set(key, (delivered) => {
            clearTimeout(timer);
            resolve(delivered);
        });
    });
}

module.exports = {
    markMessageDelivered,
    waitForDeliveryAck
};
