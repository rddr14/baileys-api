'use strict';

/**
 * Service de presença (P2-3).
 *
 * Regra de negócio comum a:
 * - nativa `POST /:sessionId/presence` (`routes/presence.js`);
 * - Evolution `POST /chat/sendPresence/:instance` (`evolution/chats.js`).
 *
 * Só a regra "enviar presença e opcionalmente agendar `paused` após N ms" é
 * compartilhada. Cada adaptador mantém suas diferenças de contrato:
 * - JID: nativa usa `toPhoneJid`, Evolution usa `resolveJid` tolerante;
 * - nativa em modo `wait` aguarda e envia `paused` sincronamente;
 * - Evolution sempre responde imediatamente e agenda o `paused`.
 */

/**
 * Envia a presença inicial (`composing`, `recording`, ...) para `jid`.
 * @returns {Promise<void>}
 */
async function sendPresence(socket, jid, action) {
    await socket.sendPresenceUpdate(action, jid);
}

/**
 * Agenda o "paused" assíncrono após `durationMs`.
 * Retorna uma função `cancel` idempotente (útil em testes/shutdown).
 */
function schedulePause(socket, jid, durationMs, { onError } = {}) {
    const timer = setTimeout(async () => {
        try {
            await socket.sendPresenceUpdate('paused', jid);
        } catch (err) {
            if (typeof onError === 'function') onError(err);
        }
    }, durationMs);
    // Mantém a referência ativa igual ao histórico (setTimeout sem unref), para
    // não alterar o comportamento de processos curtos. Retorna `cancel` idempotente.
    return () => clearTimeout(timer);
}

/**
 * Aguarda `durationMs` e envia `paused` na mesma execução (modo síncrono).
 */
async function pauseWithDelay(socket, jid, durationMs) {
    await new Promise((resolve) => setTimeout(resolve, durationMs));
    await socket.sendPresenceUpdate('paused', jid).catch(() => {});
}

module.exports = {
    sendPresence,
    schedulePause,
    pauseWithDelay
};
