const { pendingDeliveryAcks, deliveredMessageIds } = require('./state');

function markMessageDelivered(sessionId, messageId) {
    if (!messageId) return;
    const key = `${sessionId}:${messageId}`;
    deliveredMessageIds.add(key);
    const cleanupTimer = setTimeout(() => deliveredMessageIds.delete(key), 120000); // Limpa cache após 2 min
    if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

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
