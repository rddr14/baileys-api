const { downloadMediaMessage } = require('@whiskeysockets/baileys');
const pino = require('pino');
const { sessions, getPhoneVariants, normalizeChatTargetJid, unwrapBaileysMessageContent } = require('./state');

function getSocket(sessionId) {
    if (!sessions[sessionId] || !sessions[sessionId].sock) {
        throw new Error(`Sessão ${sessionId} não iniciada`);
    }
    return sessions[sessionId].sock;
}

function getStore(sessionId) {
    if (!sessions[sessionId]) return null;
    return sessions[sessionId].store;
}

function findChatMessagesByPhone(sessionId, phoneOrJid) {
    const store = getStore(sessionId);
    if (!store || !store.messages) return [];

    if (!phoneOrJid) {
        const all = [];
        for (const j in store.messages) {
            all.push(...(store.messages[j] || []));
        }
        return all;
    }

    const rawStr = String(phoneOrJid);
    const variants = new Set(getPhoneVariants(rawStr));
    const collected = [];
    const seenIds = new Set();

    const addIfMatch = (msg) => {
        const id = msg?.key?.id;
        if (id && seenIds.has(id)) return;
        if (id) seenIds.add(id);
        collected.push(msg);
    };

    for (const [jidKey, list] of Object.entries(store.messages)) {
        const jidClean = jidKey.replace(/@.*/g, '').replace(/\D/g, '');
        const keyMatches = jidKey === rawStr || (jidClean && variants.has(jidClean));

        for (const msg of (list || [])) {
            if (keyMatches) {
                addIfMatch(msg);
                continue;
            }
            const alt = msg?.key?.remoteJidAlt || '';
            const altClean = alt.replace(/@.*/g, '').replace(/\D/g, '');
            if (alt && (alt === rawStr || (altClean && variants.has(altClean)))) {
                addIfMatch(msg);
            }
        }
    }

    return collected;
}

function getMessageMetadata(sessionId, messageId) {
    const store = getStore(sessionId);
    if (!store || !store.messages || !messageId) {
        return { mimetype: null, fileName: null };
    }

    let targetMsg = null;
    for (const jid in store.messages) {
        targetMsg = (store.messages[jid] || []).find(m => m.key?.id === messageId);
        if (targetMsg) break;
    }

    if (!targetMsg && Array.isArray(store.statuses)) {
        const statusEntry = store.statuses.find(s => s.id === messageId);
        if (statusEntry?.raw) targetMsg = statusEntry.raw;
    }

    if (!targetMsg || !targetMsg.message) {
        return { mimetype: null, fileName: null };
    }

    const content = unwrapBaileysMessageContent(targetMsg.message);
    if (content.imageMessage) {
        return {
            mimetype: content.imageMessage.mimetype || 'image/jpeg',
            fileName: null
        };
    }
    if (content.videoMessage) {
        return {
            mimetype: content.videoMessage.mimetype || 'video/mp4',
            fileName: null
        };
    }
    if (content.audioMessage) {
        return {
            mimetype: content.audioMessage.mimetype || 'audio/ogg',
            fileName: null
        };
    }
    if (content.documentMessage) {
        return {
            mimetype: content.documentMessage.mimetype || 'application/octet-stream',
            fileName: content.documentMessage.fileName || content.documentMessage.title || 'documento'
        };
    }
    if (content.stickerMessage) {
        return {
            mimetype: content.stickerMessage.mimetype || 'image/webp',
            fileName: 'sticker.webp'
        };
    }

    return { mimetype: null, fileName: null };
}

async function downloadMedia(sessionId, messageId) {
    if (!sessions[sessionId]) throw new Error(`Sessão ${sessionId} não encontrada.`);

    const store = sessions[sessionId].store;
    let msg = null;

    for (const jid in store.messages) {
        msg = store.messages[jid].find(m => m.key.id === messageId);
        if (msg) break;
    }

    if (!msg && Array.isArray(store.statuses)) {
        const statusEntry = store.statuses.find(s => s.id === messageId);
        if (statusEntry?.raw) msg = statusEntry.raw;
    }

    if (!msg) throw new Error('Mensagem não encontrada na memória (pode ter expirado).');

    const buffer = await downloadMediaMessage(
        msg,
        'buffer',
        { },
        { logger: pino({ level: 'silent' }), reuploadRequest: sessions[sessionId].sock.updateMediaMessage }
    );
    return buffer;
}

/**
 * Requests on-demand message history from WhatsApp for a given chat/group JID.
 */
async function fetchChatHistory(sessionId, { jid, count = 50 } = {}) {
    const sock = getSocket(sessionId);
    const store = getStore(sessionId);
    const targetJid = normalizeChatTargetJid(jid);
    if (!targetJid) {
        throw new Error('Parâmetro "jid" inválido ou obrigatório.');
    }

    const msgCount = Math.max(1, Math.min(500, Number(count) || 50));
    const list = Array.isArray(store?.messages?.[targetJid]) ? store.messages[targetJid] : [];

    let oldestMsgKey = { remoteJid: targetJid, fromMe: false, id: 'init' };
    let oldestMsgTimestamp = Date.now();

    if (list.length > 0) {
        let oldest = list[0];
        let minTs = Infinity;
        for (const m of list) {
            let rawTs = m?.messageTimestamp;
            if (rawTs && typeof rawTs === 'object' && typeof rawTs.low === 'number') {
                rawTs = rawTs.low;
            }
            const numTs = Number(rawTs);
            if (Number.isFinite(numTs) && numTs > 0 && numTs < minTs) {
                minTs = numTs;
                oldest = m;
            }
        }
        if (oldest?.key?.id) {
            oldestMsgKey = {
                remoteJid: oldest.key.remoteJid || targetJid,
                fromMe: Boolean(oldest.key.fromMe),
                id: oldest.key.id
            };
        }
        if (Number.isFinite(minTs) && minTs > 0) {
            oldestMsgTimestamp = minTs < 1e12 ? minTs * 1000 : minTs;
        }
    }

    await sock.fetchMessageHistory(msgCount, oldestMsgKey, oldestMsgTimestamp || Date.now());
    return {
        success: true,
        message: 'Solicitação de histórico enviada ao WhatsApp'
    };
}

module.exports = {
    findChatMessagesByPhone,
    getMessageMetadata,
    downloadMedia,
    fetchChatHistory
};
