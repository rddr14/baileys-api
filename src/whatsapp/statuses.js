const {
    STATUS_TTL_MS,
    MAX_STATUS_MESSAGES,
    STATUS_RECEIPTS_MAX_KEYS,
    STATUS_RECEIPTS_MAX_PER_STATUS,
    isStatusJid,
    normalizeUserJid,
    unwrapBaileysMessageContent
} = require('./state');

/**
 * Poda `store.statuses` (TTL de 24h + cap) e, na MESMA passada, poda
 * `store.statusReceipts`: remove leitores de statuses que saíram da lista
 * (expirados/descartados) e aplica os caps por chave/leitores.
 */
function pruneStatuses(store) {
    if (!store || !Array.isArray(store.statuses)) return;
    const cutoffSec = Math.floor((Date.now() - STATUS_TTL_MS) / 1000);
    store.statuses = store.statuses.filter((entry) => !entry.timestamp || entry.timestamp >= cutoffSec);
    if (store.statuses.length > MAX_STATUS_MESSAGES) {
        store.statuses = store.statuses.slice(store.statuses.length - MAX_STATUS_MESSAGES);
    }
    pruneStatusReceipts(store, store.statuses);
}

/**
 * P1-3: limita `store.statusReceipts`. Quando recebe `liveStatuses` (array de
 * statuses ainda válidos), remove primeiro os leitores de statuses que não
 * existem mais; em seguida mantém no máximo `STATUS_RECEIPTS_MAX_KEYS` statuses
 * conhecidos (os mais recentes) e `STATUS_RECEIPTS_MAX_PER_STATUS` leitores por
 * status.
 */
function pruneStatusReceipts(store, liveStatuses = null) {
    if (!store || !store.statusReceipts || typeof store.statusReceipts !== 'object') return;
    if (Array.isArray(liveStatuses)) {
        const liveIds = new Set(liveStatuses.map((entry) => entry?.id).filter(Boolean));
        for (const key of Object.keys(store.statusReceipts)) {
            if (!liveIds.has(key)) delete store.statusReceipts[key];
        }
    }
    const keys = Object.keys(store.statusReceipts);
    if (keys.length > STATUS_RECEIPTS_MAX_KEYS) {
        const keep = new Set(keys.slice(keys.length - STATUS_RECEIPTS_MAX_KEYS));
        for (const key of keys) {
            if (!keep.has(key)) delete store.statusReceipts[key];
        }
    }
    for (const id of Object.keys(store.statusReceipts)) {
        const list = store.statusReceipts[id];
        if (Array.isArray(list) && list.length > STATUS_RECEIPTS_MAX_PER_STATUS) {
            store.statusReceipts[id] = list.slice(list.length - STATUS_RECEIPTS_MAX_PER_STATUS);
        }
    }
}

function normalizeStatusTimestamp(rawTs) {
    let ts = rawTs;
    if (ts && typeof ts === 'object' && typeof ts.low === 'number') {
        ts = ts.low;
    }
    ts = Number(ts) || Math.floor(Date.now() / 1000);
    if (ts > 10000000000) {
        ts = Math.floor(ts / 1000);
    }
    return ts;
}

function recordStatusMessage(store, msg) {
    if (!store || !msg?.key?.id || !isStatusJid(msg.key?.remoteJid)) return false;
    if (!Array.isArray(store.statuses)) store.statuses = [];

    const content = unwrapBaileysMessageContent(msg.message);
    if (content?.protocolMessage?.type === 0 && content?.protocolMessage?.key?.id) {
        const revokedId = content.protocolMessage.key.id;
        store.statuses = store.statuses.filter((entry) => entry.id !== revokedId);
        return true;
    }

    let type = 'unknown';
    let text = null;
    let caption = null;
    let mimetype = null;
    let backgroundArgb = null;
    let font = null;
    let seconds = null;

    if (typeof content.conversation === 'string') {
        type = 'text';
        text = content.conversation;
    } else if (content.extendedTextMessage) {
        type = 'text';
        text = content.extendedTextMessage.text || '';
        backgroundArgb = content.extendedTextMessage.backgroundArgb ?? null;
        font = content.extendedTextMessage.font ?? null;
    } else if (content.imageMessage) {
        type = 'image';
        caption = content.imageMessage.caption || null;
        mimetype = content.imageMessage.mimetype || 'image/jpeg';
    } else if (content.videoMessage) {
        type = 'video';
        caption = content.videoMessage.caption || null;
        mimetype = content.videoMessage.mimetype || 'video/mp4';
        seconds = content.videoMessage.seconds ?? null;
    } else if (content.audioMessage) {
        type = 'audio';
        mimetype = content.audioMessage.mimetype || 'audio/ogg';
        seconds = content.audioMessage.seconds ?? null;
        backgroundArgb = content.audioMessage.backgroundArgb ?? null;
    }

    const participant = normalizeUserJid(msg.key?.participant || msg.key?.participantAlt || msg.participant || '') || null;
    const entry = {
        id: msg.key.id,
        participant,
        fromMe: Boolean(msg.key?.fromMe),
        pushName: msg.pushName || null,
        timestamp: normalizeStatusTimestamp(msg.messageTimestamp),
        type,
        text,
        caption,
        mimetype,
        backgroundArgb,
        font,
        seconds,
        raw: msg
    };

    const existingIdx = store.statuses.findIndex((item) => item.id === entry.id);
    if (existingIdx !== -1) {
        store.statuses[existingIdx] = entry;
    } else {
        store.statuses.push(entry);
    }
    pruneStatuses(store);
    return true;
}

function recordStatusReceipt(store, item) {
    if (!store || !isStatusJid(item?.key?.remoteJid) || !item?.key?.id) return false;
    const msgId = item.key.id;
    const userJid = normalizeUserJid(item.receipt?.userJid || item.key?.participant || '') || item.receipt?.userJid || null;
    if (!userJid) return false;

    if (!store.statusReceipts[msgId]) store.statusReceipts[msgId] = [];
    const list = store.statusReceipts[msgId];
    const receiptEntry = {
        userJid,
        receiptTimestamp: item.receipt?.receiptTimestamp ?? null,
        readTimestamp: item.receipt?.readTimestamp ?? null
    };
    const idx = list.findIndex((r) => r.userJid === userJid);
    if (idx !== -1) {
        list[idx] = {
            userJid,
            receiptTimestamp: receiptEntry.receiptTimestamp ?? list[idx].receiptTimestamp,
            readTimestamp: receiptEntry.readTimestamp ?? list[idx].readTimestamp
        };
    } else {
        list.push(receiptEntry);
        if (list.length > STATUS_RECEIPTS_MAX_PER_STATUS) {
            list.splice(0, list.length - STATUS_RECEIPTS_MAX_PER_STATUS);
        }
    }
    pruneStatusReceipts(store);
    return true;
}

module.exports = {
    pruneStatuses,
    pruneStatusReceipts,
    normalizeStatusTimestamp,
    recordStatusMessage,
    recordStatusReceipt
};
