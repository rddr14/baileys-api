'use strict';

/**
 * Extrai um preview textual da última mensagem, desembrulhando wrappers
 * comuns (ephemeral, viewOnce, documentWithCaption) até 4 níveis.
 */
function extractLastMessagePreview(msg) {
    if (!msg || !msg.message) return '';
    let m = msg.message;
    for (let i = 0; i < 4; i++) {
        if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
        else if (m.viewOnceMessage?.message) m = m.viewOnceMessage.message;
        else if (m.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;
        else if (m.viewOnceMessageV2Extension?.message) m = m.viewOnceMessageV2Extension.message;
        else if (m.documentWithCaptionMessage?.message) m = m.documentWithCaptionMessage.message;
        else break;
    }

    if (m.conversation) return m.conversation;
    if (m.extendedTextMessage?.text) return m.extendedTextMessage.text;
    if (m.imageMessage) return m.imageMessage.caption || '[Imagem]';
    if (m.videoMessage) return m.videoMessage.caption || '[Vídeo]';
    if (m.audioMessage) return '[Áudio]';
    if (m.documentMessage) return m.documentMessage.caption || `[Documento] ${m.documentMessage.fileName || ''}`.trim();
    if (m.stickerMessage) return '[Figurinha]';
    if (m.locationMessage || m.liveLocationMessage) return '[Localização]';
    if (m.contactMessage) return `[Contato] ${m.contactMessage.displayName || ''}`.trim();
    return '';
}

/**
 * Normaliza timestamps (número, objeto Long com `.low`, ou string) para
 * segundos. Valores em milissegundos são convertidos para segundos.
 */
function normalizeMessageTimestamp(rawTs, fallbackTs = 0) {
    let ts = rawTs;
    if (ts && typeof ts === 'object' && typeof ts.low === 'number') {
        ts = ts.low;
    }
    ts = Number(ts) || Number(fallbackTs) || 0;
    if (ts > 10000000000) {
        ts = Math.floor(ts / 1000);
    }
    return ts;
}

/**
 * Resolve a opção `quoted` para envio de mensagem a partir do corpo da
 * requisição, procurando a mensagem original no store.
 *
 * @param {Function} getStore recebe o identificador de sessão e devolve o store.
 * @param {string} instance identificador de sessão/instância.
 * @param {string} jid JID do chat de destino.
 * @param {object} reqBody corpo da requisição (pode conter quoted/options/quotedId).
 */
function resolveQuotedOption(getStore, instance, jid, reqBody) {
    const { quoted, options: msgOpts, quotedId } = reqBody || {};
    const qKey = quoted?.key || msgOpts?.quoted?.key || (quotedId ? { id: quotedId } : null);
    if (!qKey || !qKey.id) return {};

    const store = getStore(instance);
    if (store && store.messages) {
        const chatMsgs = store.messages[jid] || [];
        const found = chatMsgs.find(m => m.key?.id === qKey.id);
        if (found) {
            return { quoted: found };
        }
        for (const list of Object.values(store.messages)) {
            const anyFound = (list || []).find(m => m.key?.id === qKey.id);
            if (anyFound) {
                return { quoted: anyFound };
            }
        }
    }

    return {
        quoted: {
            key: {
                remoteJid: qKey.remoteJid || jid,
                fromMe: Boolean(qKey.fromMe),
                id: qKey.id
            },
            message: quoted?.message || { conversation: '' }
        }
    };
}

module.exports = {
    extractLastMessagePreview,
    normalizeMessageTimestamp,
    resolveQuotedOption
};
