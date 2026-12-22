'use strict';

/**
 * Service de envio de mensagens (P2-3).
 *
 * Centraliza a MONTAGEM do conteúdo Baileys (texto, mídia, áudio, localização,
 * contato/vCard, enquete, reação, leitura e encaminhamento) usada tanto pelas
 * rotas nativas (`src/routes/*`) quanto pela camada Evolution
 * (`src/evolution/*`).
 *
 * O service NÃO valida payload nem serializa HTTP: recebe valores já
 * normalizados e devolve o resultado nativo do `sock.sendMessage`/`readMessages`.
 * Cada adaptador mantém seu formato de resposta (nativa `{ success, result }` /
 * `{ status: 'SUCCESS' }`; Evolution `result` cru).
 *
 * Diferenças históricas preservadas POR PARÂMETRO (`mediaOptions`):
 * - `includeMediaMimetype` — nativa inclui mimetype em image/video; Evolution não.
 * - áudio — nativa usa o mimetype informado e `ptt` opcional; Evolution fixa
 *   `audio/ogg` (sendMedia) ou `audio/mp4 + ptt` (sendWhatsAppAudio).
 *
 * TODO adapter resolve o JID (strict/fallback) e as mensagens citadas antes de
 * chamar o service.
 */

const fs = require('fs');
const messagingMedia = require('./messagingMedia');
const DEFAULT_MEDIA_TYPE = 'document';
const DEFAULT_AUDIO_MIMETYPE = 'audio/ogg';

/** Simula "digitando"/"gravando" durante `delayMs` e finaliza com `paused`. */
async function typingDelay(socket, jid, action, delayMs) {
    if (!(delayMs > 0)) return;
    await socket.sendPresenceUpdate(action || 'composing', jid).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    await socket.sendPresenceUpdate('paused', jid).catch(() => {});
}

/** Remove o prefixo `data:*;base64,` de um payload base64 inline. */
function stripBase64Prefix(raw) {
    const str = String(raw ?? '');
    return str.includes(';base64,') ? str.split(';base64,')[1] : str;
}

/**
 * Resolve a mensagem citada (quoted) garantindo que o objeto tenha `.message`.
 * Baileys 7.x exige o conteúdo da original; um `quoted` só com `key` dispara
 * `Cannot read properties of undefined`.
 *
 * @param {Function} findById (id) => mensagem|undefined — injetado pelo adapter
 * @param {string|null} quotedId
 * @param {Function} [onNotFound] callback opcional de observabilidade
 * @returns {object} opções `{ quoted }` ou `{}`
 */
function resolveQuoted(findById, quotedId, onNotFound) {
    if (!quotedId) return {};
    const quotedMsg = typeof findById === 'function' ? findById(quotedId) : null;
    if (quotedMsg && quotedMsg.message) return { quoted: quotedMsg };
    if (typeof onNotFound === 'function') onNotFound(quotedId);
    return {};
}

/**
 * Extrai (buffer, mimetype, fileName) de um upload multer, base64 inline ou
 * campo `file` textual. Mantém a precedência histórica da rota nativa
 * `messages/media`.
 */
function extractMediaInput({ file, base64, body = {} }, { readFile = fs.readFileSync } = {}) {
    if (file) {
        return { buffer: readFile(file.path), mimetype: file.mimetype, fileName: file.originalname };
    }
    if (base64) {
        return {
            buffer: Buffer.from(stripBase64Prefix(base64), 'base64'),
            mimetype: body.mimetype || 'application/octet-stream',
            fileName: body.fileName || body.filename || 'arquivo'
        };
    }
    // Multipart com `file` apenas textual (sem req.file): buffer vazio.
    return {
        buffer: Buffer.alloc(0),
        mimetype: body.mimetype || 'application/octet-stream',
        fileName: body.fileName || body.filename || String(body.file)
    };
}

/**
 * Monta o payload de mídia do Baileys.
 *
 * @param {object} input { buffer, mimetype, fileName }
 * @param {object} opts
 * @param {string} opts.type  'image' | 'video' | 'audio' | outro (document)
 * @param {string} [opts.caption]
 * @param {boolean|string|number} [opts.ptt]
 * @param {boolean} [opts.includeMediaMimetype=true] image/video recebem mimetype
 * @param {boolean} [opts.audioMp4Ptt=false]  áudio como `audio/mp4` + `ptt`
 * @param {string} [opts.audioMimetype]       sobrescreve o mimetype de áudio
 */
function buildMediaPayload({ buffer, mimetype, fileName }, {
    type,
    caption,
    ptt,
    includeMediaMimetype = true,
    audioMp4Ptt = false,
    audioMimetype = DEFAULT_AUDIO_MIMETYPE
} = {}) {
    const payload = {};
    const mediaType = type || DEFAULT_MEDIA_TYPE;
    const hasUsefulMime = Boolean(mimetype) && mimetype !== 'application/octet-stream';

    if (mediaType === 'image') {
        payload.image = buffer;
        if (includeMediaMimetype && hasUsefulMime) payload.mimetype = mimetype;
        if (caption) payload.caption = caption;
    } else if (mediaType === 'video') {
        payload.video = buffer;
        if (includeMediaMimetype && hasUsefulMime) payload.mimetype = mimetype;
        if (caption) payload.caption = caption;
    } else if (mediaType === 'audio') {
        payload.audio = buffer;
        if (audioMp4Ptt) {
            payload.mimetype = 'audio/mp4';
            payload.ptt = true;
        } else {
            payload.mimetype = audioMimetype;
            if (ptt === true || ptt === 'true' || ptt === '1' || ptt === 1) payload.ptt = true;
        }
    } else {
        payload.document = buffer;
        if (mimetype) payload.mimetype = mimetype;
        if (fileName) payload.fileName = fileName;
        if (caption) payload.caption = caption;
    }
    return payload;
}

async function sendText(socket, jid, text, { options = {}, typing = 0 } = {}) {
    await typingDelay(socket, jid, 'composing', typing);
    return socket.sendMessage(jid, { text }, options);
}

async function sendMedia(socket, jid, input, {
    type,
    caption,
    ptt,
    options = {},
    typing = 0,
    mediaOptions = {}
} = {}) {
    const payload = buildMediaPayload(input, { type, caption, ptt, ...mediaOptions });
    await typingDelay(socket, jid, 'composing', typing);
    return socket.sendMessage(jid, payload, options);
}

/** Simula gravação de áudio e envia `audio/mp4` como PTT (nota de voz). */
async function sendWhatsAppAudio(socket, jid, buffer, { options = {}, typing = 0 } = {}) {
    await typingDelay(socket, jid, 'recording', typing);
    return socket.sendMessage(jid, {
        audio: buffer,
        mimetype: 'audio/mp4',
        ptt: true
    }, options);
}

/**
 * Sanitiza um nome de contato para uso em uma única propriedade vCard.
 *
 * Substitui quebras de linha (`\r\n`, `\r`, `\n`) e caracteres de controle por
 * espaço, colapsa espaços múltiplos e faz `trim`. Isso impede que um nome como
 * `"Maria\nTEL:..."` injete propriedades vCard (`TEL:`, `NOTE:`, `EMAIL:`, etc.).
 */
function sanitizeVCardName(value) {
    return String(value ?? '')
        // Control chars C0/C1 (mantém apenas espaços normais fora desta faixa).
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Sanitiza um valor textual para uma única propriedade vCard (Q-4).
 *
 * Mantém a mesma defesa de `sanitizeVCardName` contra injeção de linha, mas
 * preserva o valor original separado por `;`/`,` — que o vCard 3.0 usa para
 * `ORG` (componentes) e listas. A remoção de `\` evita sequências de escape.
 */
function sanitizeVCardValue(value) {
    return String(value ?? '')
        .replace(/\\/g, '')
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Monta o vCard 3.0 de um contato.
 *
 * Campos obrigatórios: `fullName` (sanitizado) + `cleanPhone` (apenas dígitos).
 * Campos opcionais (Q-4): `organization` (`ORG`), `email` (`EMAIL`) e `url`
 * (`URL`). Qualquer tentativa de injeção de linha (`\r`, `\n`, etc.) é
 * neutralizada — o vCard preserva a mesma estrutura base de 5 linhas sem
 * os campos opcionais e nunca ganha uma linha forjada.
 *
 * @param {string} fullName
 * @param {string} cleanPhone
 * @param {{ organization?: string, email?: string, url?: string }} [extra]
 */
function buildVCard(fullName, cleanPhone, extra = {}) {
    const digits = String(cleanPhone ?? '').replace(/[^0-9]/g, '');
    const name = sanitizeVCardName(fullName) || digits;
    const opts = extra && typeof extra === 'object' ? extra : {};
    const org = sanitizeVCardValue(opts.organization ?? opts.org);
    const email = sanitizeVCardValue(opts.email);
    const url = sanitizeVCardValue(opts.url);
    const extraLines = [];
    if (org) extraLines.push(`ORG:${org}`);
    if (email) extraLines.push(`EMAIL:${email}`);
    if (url) extraLines.push(`URL:${url}`);
    return [
        'BEGIN:VCARD',
        'VERSION:3.0',
        `FN:${name}`,
        ...extraLines,
        `TEL;type=CELL;type=VOICE;waid=${digits}:+${digits}`,
        'END:VCARD'
    ].join('\n');
}

async function sendLocation(socket, jid, { latitude, longitude, name, address }, { options = {} } = {}) {
    return socket.sendMessage(jid, {
        location: {
            degreesLatitude: latitude,
            degreesLongitude: longitude,
            name: name || '',
            address: address || ''
        }
    }, options);
}

/**
 * Envia um cartão de contato (vCard). Aceita um contato `{ name, phone }` ou
 * uma lista de contatos `{ fullName, phoneNumber|wuid }` (Evolution sendContact).
 */
async function sendContact(socket, jid, contacts, {
    options = {},
    defaultDisplayName = 'Contato'
} = {}) {
    const list = Array.isArray(contacts) ? contacts : [contacts];
    // Contratos: nativa exige `contactName`; Evolution usa `defaultDisplayName`
    // ('Contato') quando o contato não traz `name`/`fullName`. Mantemos o
    // fallback histórico (não cair para o telefone) — apenas sanitizado.
    const first = list[0] && typeof list[0] === 'object' ? list[0] : {};
    const cards = list.map((c) => {
        const item = c && typeof c === 'object' ? c : {};
        const cleanPhone = String(item.phone ?? item.phoneNumber ?? item.wuid ?? '').replace(/[^0-9]/g, '');
        return {
            vcard: buildVCard(item.name || item.fullName || cleanPhone, cleanPhone, {
                organization: item.organization ?? item.org,
                email: item.email,
                url: item.url
            })
        };
    });
    const displayName = sanitizeVCardName(first.name || first.fullName)
        || defaultDisplayName;
    return socket.sendMessage(jid, {
        contacts: { displayName, contacts: cards }
    }, options);
}

/** Envia uma enquete; `values` deve chegar já normalizado (array de strings). */
async function sendPoll(socket, jid, { name, values, selectableCount }, { options = {} } = {}) {
    return socket.sendMessage(jid, {
        poll: {
            name: name || 'Enquete',
            values: Array.isArray(values) ? values : [],
            selectableCount: Number(selectableCount) || 1
        }
    }, options);
}

/**
 * Envia/remove reação. O `key` é responsabilidade do adapter (nativa monta
 * `{ id, remoteJid }`; Evolution usa a `key` crua do payload).
 */
async function sendReaction(socket, jid, { emoji, key }, { options = {} } = {}) {
    return socket.sendMessage(jid, { react: { text: emoji, key } }, options);
}

/** Marca mensagens como lidas. Aceita uma única key ou uma lista. */
async function markAsRead(socket, keys) {
    const list = Array.isArray(keys) ? keys : [keys];
    if (list.length === 0) return;
    await socket.readMessages(list);
}

/**
 * Edita o texto de uma mensagem já enviada (M-4).
 *
 * Baileys sinaliza edição enviando `{ text, edit: <key> }`. O `key` completo
 * (`id`, `remoteJid`, `participant`, `fromMe`) é responsabilidade do adapter.
 */
async function editMessage(socket, jid, { text, key }, { options = {} } = {}) {
    return socket.sendMessage(jid, { text, edit: key }, options);
}

/** Apaga a mensagem para todos enviando `{ delete: <key> }` (M-4). */
async function deleteMessageForEveryone(socket, jid, { key }, { options = {} } = {}) {
    return socket.sendMessage(jid, { delete: key }, options);
}

/**
 * Agrega os votos de uma enquete (M-5) a partir da mensagem armazenada.
 *
 * `aggregate` é injetado pelo adapter (`getAggregateVotesInPollMessage`),
 * evitando dependência direta do Baileys no service. `meId` identifica o
 * próprio usuário para excluí-lo dos votantes, como faz o Baileys.
 *
 * @param {object} storedMessage mensagem com `message` (pollCreation*) e `pollUpdates`
 * @param {Function} aggregate (storedMessage, meId) => [{ name, voters }]
 * @param {string} [meId]
 */
function getPollVote(storedMessage, aggregate, meId) {
    if (!storedMessage || typeof aggregate !== 'function') return [];
    return aggregate(storedMessage, meId) || [];
}

module.exports = {
    DEFAULT_MEDIA_TYPE,
    DEFAULT_AUDIO_MIMETYPE,
    typingDelay,
    stripBase64Prefix,
    resolveQuoted,
    extractMediaInput,
    buildMediaPayload,
    sanitizeVCardName,
    sanitizeVCardValue,
    buildVCard,
    sendText,
    sendMedia,
    sendWhatsAppAudio,
    sendLocation,
    sendContact,
    sendPoll,
    sendReaction,
    markAsRead,
    editMessage,
    deleteMessageForEveryone,
    getPollVote,
    ...messagingMedia
};
