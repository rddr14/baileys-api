const { jidNormalizedUser } = require('@whiskeysockets/baileys');

const { isIgnoredJid, normalizeUserJid } = require('./state');
const { getSocket, getStore } = require('./connection');
const { recordStatusMessage, pruneStatuses } = require('./statuses');

function findMessageById(sessionId, messageId) {
    const store = getStore(sessionId);
    if (!store || !store.messages || !messageId) {
        return null;
    }

    for (const jid in store.messages) {
        const found = (store.messages[jid] || []).find(m => m.key?.id === messageId);
        if (found) return found;
    }

    if (Array.isArray(store.statuses)) {
        const statusEntry = store.statuses.find(s => s.id === messageId);
        if (statusEntry?.raw) return statusEntry.raw;
    }

    return null;
}

// ==========================================
// STATUS / STORIES (status@broadcast, Recado e Privacidade)
// ==========================================

function normalizeStatusTargetJid(value) {
    if (!value || typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (trimmed.includes('@s.whatsapp.net') || trimmed.includes('@lid')) {
        return normalizeUserJid(trimmed);
    }
    const clean = trimmed.replace(/@.*/g, '').replace(/\D/g, '');
    if (!clean) return null;
    return `${clean}@s.whatsapp.net`;
}

function resolveStatusJidList(sessionId, { statusJidList, allContacts = false } = {}) {
    const sock = getSocket(sessionId);
    const store = getStore(sessionId);
    const jids = new Set();

    const meJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;
    if (meJid) jids.add(meJid);

    const hasExplicitList = Array.isArray(statusJidList) && statusJidList.length > 0;
    if (hasExplicitList) {
        for (const item of statusJidList) {
            const normalized = normalizeStatusTargetJid(String(item || ''));
            if (normalized) jids.add(normalized);
        }
    }

    if (allContacts || !hasExplicitList) {
        if (store?.contacts) {
            for (const c of Object.values(store.contacts)) {
                const candidate = c?.id;
                if (candidate && candidate.endsWith('@s.whatsapp.net') && !isIgnoredJid(candidate)) {
                    jids.add(normalizeUserJid(candidate));
                }
            }
        }
        if (store?.chats) {
            for (const ch of Object.values(store.chats)) {
                const candidate = ch?.id;
                if (candidate && candidate.endsWith('@s.whatsapp.net') && !isIgnoredJid(candidate)) {
                    jids.add(normalizeUserJid(candidate));
                }
            }
        }
    }

    return Array.from(jids).filter(Boolean);
}

async function sendTextStatus(sessionId, { text, backgroundColor, font, statusJidList, allContacts } = {}) {
    if (!text || String(text).trim() === '') {
        throw new Error('O parâmetro "text" é obrigatório.');
    }

    const sock = getSocket(sessionId);
    const store = getStore(sessionId);
    const recipients = resolveStatusJidList(sessionId, { statusJidList, allContacts });

    const result = await sock.sendMessage(
        'status@broadcast',
        { text: String(text) },
        {
            backgroundColor: backgroundColor || '#315575',
            font: font !== undefined && font !== null ? Number(font) : 0,
            statusJidList: recipients,
            broadcast: true
        }
    );

    if (store && result) {
        recordStatusMessage(store, result);
    }

    return {
        success: true,
        messageId: result?.key?.id || null,
        recipientsCount: recipients.length,
        result
    };
}

async function sendMediaStatus(sessionId, { type, buffer, mimetype, caption, backgroundColor, statusJidList, allContacts } = {}) {
    const cleanType = String(type || '').toLowerCase();
    if (!['image', 'video', 'audio'].includes(cleanType)) {
        throw new Error('Tipo de mídia inválido para status. Use "image", "video" ou "audio".');
    }
    if (!buffer || !Buffer.isBuffer(buffer)) {
        throw new Error('Conteúdo de mídia (buffer) é obrigatório.');
    }

    const sock = getSocket(sessionId);
    const store = getStore(sessionId);
    const recipients = resolveStatusJidList(sessionId, { statusJidList, allContacts });

    const payload = {};
    if (cleanType === 'image') {
        payload.image = buffer;
        if (caption) payload.caption = String(caption);
        if (mimetype) payload.mimetype = mimetype;
    } else if (cleanType === 'video') {
        payload.video = buffer;
        if (caption) payload.caption = String(caption);
        if (mimetype) payload.mimetype = mimetype;
    } else {
        payload.audio = buffer;
        payload.ptt = true;
        payload.mimetype = mimetype || 'audio/ogg; codecs=opus';
    }

    const options = {
        statusJidList: recipients,
        broadcast: true
    };
    if (backgroundColor) {
        options.backgroundColor = backgroundColor;
    }

    const result = await sock.sendMessage('status@broadcast', payload, options);
    if (store && result) {
        recordStatusMessage(store, result);
    }

    return {
        success: true,
        messageId: result?.key?.id || null,
        recipientsCount: recipients.length,
        result
    };
}

async function deleteStatus(sessionId, { messageId, statusJidList, allContacts } = {}) {
    if (!messageId) {
        throw new Error('O parâmetro "messageId" é obrigatório.');
    }
    const sock = getSocket(sessionId);
    const store = getStore(sessionId);
    const recipients = resolveStatusJidList(sessionId, { statusJidList, allContacts });
    const meJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : undefined;

    const result = await sock.sendMessage(
        'status@broadcast',
        {
            delete: {
                remoteJid: 'status@broadcast',
                fromMe: true,
                id: String(messageId),
                participant: meJid
            }
        },
        { statusJidList: recipients }
    );

    if (store && Array.isArray(store.statuses)) {
        store.statuses = store.statuses.filter((s) => s.id !== String(messageId));
    }

    return {
        success: true,
        deletedMessageId: String(messageId),
        result
    };
}

function listStatuses(sessionId, { participant, fromMe, limit = 50 } = {}) {
    const store = getStore(sessionId);
    if (!store) {
        throw new Error(`Sessão ${sessionId} não encontrada`);
    }

    pruneStatuses(store);
    let items = Array.isArray(store.statuses) ? [...store.statuses] : [];

    if (participant) {
        const cleanFilter = String(participant).replace(/@.*/g, '').replace(/\D/g, '');
        items = items.filter((item) => {
            if (!item.participant) return false;
            if (item.participant === participant) return true;
            const itemClean = item.participant.replace(/@.*/g, '').replace(/\D/g, '');
            return Boolean(cleanFilter && itemClean && itemClean === cleanFilter);
        });
    }

    if (fromMe !== undefined && fromMe !== null && fromMe !== '') {
        const wantFromMe = fromMe === true || fromMe === 'true' || fromMe === '1' || fromMe === 1;
        items = items.filter((item) => Boolean(item.fromMe) === wantFromMe);
    }

    items.sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0));

    const maxItems = Math.max(1, Math.min(300, Number(limit) || 50));
    const sliced = items.slice(0, maxItems).map((item) => {
        const { raw: _raw, ...rest } = item;
        return {
            ...rest,
            viewers: Array.isArray(store.statusReceipts?.[item.id]) ? store.statusReceipts[item.id] : []
        };
    });

    return {
        success: true,
        count: sliced.length,
        statuses: sliced
    };
}

async function readStatus(sessionId, { messageId, participant, keys } = {}) {
    const sock = getSocket(sessionId);
    let formattedKeys = [];

    if (Array.isArray(keys) && keys.length > 0) {
        formattedKeys = keys
            .filter((k) => k && k.id && k.participant)
            .map((k) => ({
                remoteJid: 'status@broadcast',
                id: String(k.id),
                participant: normalizeStatusTargetJid(String(k.participant))
            }))
            .filter((k) => k.participant);
    } else if (messageId && participant) {
        const participantJid = normalizeStatusTargetJid(String(participant));
        if (!participantJid) {
            throw new Error('Parâmetro "participant" inválido.');
        }
        formattedKeys = [{
            remoteJid: 'status@broadcast',
            id: String(messageId),
            participant: participantJid
        }];
    }

    if (formattedKeys.length === 0) {
        throw new Error('Informe "messageId" e "participant" (ou array "keys").');
    }

    await sock.readMessages(formattedKeys);
    return {
        success: true,
        readCount: formattedKeys.length,
        keys: formattedKeys
    };
}

async function reactStatus(sessionId, { messageId, participant, emoji } = {}) {
    if (!messageId || !participant || !emoji) {
        throw new Error('Parâmetros "messageId", "participant" e "emoji" são obrigatórios.');
    }

    const sock = getSocket(sessionId);
    const participantJid = normalizeStatusTargetJid(String(participant));
    if (!participantJid) {
        throw new Error('Parâmetro "participant" inválido.');
    }
    const meJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;
    const statusJidList = Array.from(new Set([participantJid, meJid].filter(Boolean)));

    const result = await sock.sendMessage(
        'status@broadcast',
        {
            react: {
                text: String(emoji),
                key: {
                    remoteJid: 'status@broadcast',
                    id: String(messageId),
                    participant: participantJid,
                    fromMe: false
                }
            }
        },
        { statusJidList }
    );

    return {
        success: true,
        result
    };
}
module.exports = {
    findMessageById,
    normalizeStatusTargetJid,
    resolveStatusJidList,
    sendTextStatus,
    sendMediaStatus,
    deleteStatus,
    listStatuses,
    readStatus,
    reactStatus
};
