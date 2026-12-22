'use strict';

/**
 * Envio de sticker e vídeo redondo (PTV) — fase P3-3B (M-3).
 *
 * Mantido em módulo próprio (reexportado por `services/messaging`) apenas para
 * respeitar o limite de 350 linhas de `messaging.js`. Não importa `messaging`
 * (evita ciclo): só depende de `utils/ssrf` para URLs externas.
 */

const { downloadSafeBuffer } = require('../utils/ssrf');

/**
 * Resolve o buffer de uma mídia recebida por URL externa (anti-SSRF estrito)
 * ou por base64 inline. Reutilizável por sticker e PTV nas duas camadas.
 *
 * @param {string} source URL `http(s)://...` ou base64 (com/sem prefixo data URI)
 * @returns {Promise<Buffer>}
 */
async function readMediaSource(source) {
    const str = String(source ?? '');
    if (str.startsWith('http://') || str.startsWith('https://')) {
        return (await downloadSafeBuffer(str)).buffer;
    }
    const payload = str.includes(';base64,') ? str.split(';base64,')[1] : str;
    return Buffer.from(payload, 'base64');
}

/** Envia um sticker (`{ sticker: buffer }`). */
async function sendSticker(socket, jid, buffer, { options = {} } = {}) {
    return socket.sendMessage(jid, { sticker: buffer }, options);
}

/** Envia vídeo redondo (`{ video: buffer, ptv: true }`). */
async function sendPtv(socket, jid, buffer, { options = {} } = {}) {
    return socket.sendMessage(jid, { video: buffer, ptv: true }, options);
}

module.exports = {
    readMediaSource,
    sendSticker,
    sendPtv
};
