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
 * True quando o socket expõe `sendPresenceUpdate` (guarda defensiva para
 * socket nulo/desconectado e mocks parciais).
 */
function canSendPresence(socket) {
    return Boolean(socket) && typeof socket.sendPresenceUpdate === 'function';
}

/**
 * Envia a presença inicial (`composing`, `recording`, ...) para `jid`.
 * Socket ausente/inválido não lança `TypeError` (retorna sem efeito).
 * @returns {Promise<void>}
 */
async function sendPresence(socket, jid, action) {
    if (!canSendPresence(socket)) return;
    await socket.sendPresenceUpdate(action, jid);
}

/**
 * Agenda o "paused" assíncrono após `durationMs`.
 * Retorna uma função `cancel` idempotente (útil em testes/shutdown).
 * Sem socket válido, não agenda timer e devolve um `cancel` no-op.
 */
function schedulePause(socket, jid, durationMs, { onError } = {}) {
    if (!canSendPresence(socket)) return () => {};
    const timer = setTimeout(async () => {
        try {
            if (!canSendPresence(socket)) return;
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
 * Socket ausente/inválido retorna imediatamente, sem aguardar nem lançar.
 */
async function pauseWithDelay(socket, jid, durationMs) {
    if (!canSendPresence(socket)) return;
    await new Promise((resolve) => setTimeout(resolve, durationMs));
    if (!canSendPresence(socket)) return;
    await socket.sendPresenceUpdate('paused', jid).catch(() => {});
}

module.exports = {
    canSendPresence,
    sendPresence,
    schedulePause,
    pauseWithDelay
};
