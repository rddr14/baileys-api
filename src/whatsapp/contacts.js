const { ALL_WA_PATCH_NAMES } = require('@whiskeysockets/baileys');
const globalDirectory = require('../globalDirectory');
const { sessions, isIgnoredJid, normalizeUserJid, unwrapBaileysMessageContent } = require('./state');
const { sendWebhook } = require('./webhooks');
const { findGlobalPushName, resolveParticipantIdentity } = require('./identities');

function indexLidPair(candidates) {
    const normalized = (candidates || []).map(normalizeUserJid).filter(Boolean);
    const phoneJid = normalized.find((j) => j.endsWith('@s.whatsapp.net')) || null;
    const lidJid = normalized.find((j) => j.endsWith('@lid')) || null;
    if (phoneJid && lidJid) {
        globalDirectory.recordLidMapping(lidJid, phoneJid);
    }
    return { phoneJid, lidJid };
}

function indexGroupParticipants(participants) {
    if (!Array.isArray(participants)) return;
    for (const p of participants) {
        if (!p || typeof p !== 'object') continue;
        indexLidPair([p.id, p.phoneNumber, p.lid]);
    }
}

function extractVcardsFromMessage(message) {
    if (!message || typeof message !== 'object') return;
    const content = unwrapBaileysMessageContent(message);
    const cards = [];
    if (content.contactMessage) {
        cards.push(content.contactMessage);
    }
    if (Array.isArray(content.contactsArrayMessage?.contacts)) {
        cards.push(...content.contactsArrayMessage.contacts);
    }

    for (const card of cards) {
        const vcard = typeof card?.vcard === 'string' ? card.vcard : '';
        let rawPhone = null;
        const waidMatch = vcard.match(/waid=(\d+)/i);
        if (waidMatch) {
            rawPhone = waidMatch[1];
        } else {
            const telMatch = vcard.match(/TEL[^:]*:([+\d\s()-]+)/i);
            if (telMatch) rawPhone = telMatch[1];
        }
        const phone = globalDirectory.normalizePhone(rawPhone);
        if (!phone) continue;

        let vcardName = typeof card?.displayName === 'string' ? card.displayName.trim() : '';
        if (!vcardName && vcard) {
            const fnMatch = vcard.match(/^FN(?:;[^:]*)?:([^\r\n]+)/im);
            if (fnMatch) vcardName = fnMatch[1].trim();
        }
        if (!globalDirectory.isInvalidName(vcardName)) {
            globalDirectory.upsertIdentity({ phone, vcardName });
        }
    }
}

const CONTACT_MERGE_FIELDS = ['name', 'notify', 'verifiedName', 'lid', 'phoneNumber', 'imgUrl', 'status'];

function hasValidContactLabel(contact) {
    if (!contact) return false;
    return Boolean(
        (contact.name && !globalDirectory.isInvalidName(contact.name)) ||
        (contact.notify && !globalDirectory.isInvalidName(contact.notify)) ||
        (contact.verifiedName && !globalDirectory.isInvalidName(contact.verifiedName))
    );
}

// Mescla um contato na store de forma não-destrutiva e sincroniza com o diretório global.
function mergeContact(store, incoming, options = {}) {
    if (!store || !incoming?.id || isIgnoredJid(incoming.id) || incoming.id.endsWith('@g.us')) {
        return false;
    }

    const lid = globalDirectory.normalizeLid(incoming.lid) || globalDirectory.normalizeLid(incoming.id);
    let phone = globalDirectory.normalizePhone(incoming.phoneNumber) || globalDirectory.normalizePhone(incoming.id);
    if (!phone && lid) {
        const mapped = globalDirectory.resolvePhoneFromLid(lid);
        if (mapped?.phone) phone = mapped.phone;
    }

    const prevContact = store.contacts[incoming.id] || (phone ? store.contacts[`${phone}@s.whatsapp.net`] : null);
    const prevDir = (phone || lid) ? globalDirectory.resolveIdentity(phone || lid) : null;
    const hadPrevName = hasValidContactLabel(prevContact)
        || Boolean(prevDir?.addressbookName || prevDir?.pushName || prevDir?.verifiedName);

    let changed = false;
    const applyMerge = (key, defaultId) => {
        if (!store.contacts[key]) {
            store.contacts[key] = { id: defaultId };
            changed = true;
        }
        const target = store.contacts[key];
        for (const field of CONTACT_MERGE_FIELDS) {
            const val = incoming[field];
            if (val === undefined || val === null || val === '') continue;
            if ((field === 'name' || field === 'notify' || field === 'verifiedName') && globalDirectory.isInvalidName(val)) {
                continue;
            }
            if (target[field] !== val) {
                target[field] = val;
                changed = true;
            }
        }
    };

    applyMerge(incoming.id, incoming.id);
    if (incoming.id.endsWith('@s.whatsapp.net')) {
        const num = incoming.id.split('@')[0];
        if (num) applyMerge(num, incoming.id);
    }

    if (lid && phone) {
        globalDirectory.recordLidMapping(lid, phone);
    }
    if (phone || lid) {
        globalDirectory.upsertIdentity({
            phone,
            lid,
            addressbookName: incoming.name,
            pushName: incoming.notify,
            verifiedName: incoming.verifiedName
        });
    }

    const incomingName = !globalDirectory.isInvalidName(incoming.name) ? incoming.name.trim() : null;
    const incomingNotify = !globalDirectory.isInvalidName(incoming.notify) ? incoming.notify.trim() : null;
    const incomingVerified = !globalDirectory.isInvalidName(incoming.verifiedName) ? incoming.verifiedName.trim() : null;
    const resolvedName = incomingNotify || incomingName || incomingVerified;

    if (!options.silent && store._sessionId && !hadPrevName && phone && resolvedName) {
        sendWebhook(store._sessionId, 'contact.resolved', {
            phone,
            jid: `${phone}@s.whatsapp.net`,
            lid: lid || prevDir?.lid || null,
            name: incomingName || incomingNotify || incomingVerified,
            pushName: incomingNotify || incomingName || incomingVerified
        });
    }

    return changed;
}

// Salva o pushName (nome público do WhatsApp) do remetente em store.contacts[].notify e no diretório global.
// Funciona para chats privados e grupos. NUNCA altera contact.name (nome da agenda).
function rememberPushName(store, msg, options = {}) {
    const remoteJid = msg?.key?.remoteJid || '';
    if (!remoteJid || isIgnoredJid(remoteJid)) return false;

    const candidates = remoteJid.endsWith('@g.us')
        ? [msg.key?.participant, msg.key?.participantAlt]
        : [remoteJid, msg.key?.remoteJidAlt];

    // Sempre registra o par LID <-> PN quando presente, mesmo sem pushName ou quando fromMe=true
    const { phoneJid, lidJid } = indexLidPair(candidates);

    // Extrai eventuais vCards compartilhados na mensagem
    if (msg?.message) {
        extractVcardsFromMessage(msg.message);
    }

    if (msg?.key?.fromMe) return false;

    const rawPushName = typeof msg?.pushName === 'string' ? msg.pushName.trim() : '';
    const rawVerifiedBiz = typeof msg?.verifiedBizName === 'string' ? msg.verifiedBizName.trim() : '';
    const pushName = !globalDirectory.isInvalidName(rawPushName) ? rawPushName : '';
    const verifiedBizName = !globalDirectory.isInvalidName(rawVerifiedBiz) ? rawVerifiedBiz : '';

    if (!pushName && !verifiedBizName) return false;
    if (!phoneJid && !lidJid) return false;

    const cleanPhone = globalDirectory.normalizePhone(phoneJid)
        || (lidJid ? globalDirectory.resolvePhoneFromLid(lidJid)?.phone || null : null);
    const resolvedPhoneJid = cleanPhone ? `${cleanPhone}@s.whatsapp.net` : phoneJid;

    const prevPhoneContact = resolvedPhoneJid ? store.contacts?.[resolvedPhoneJid] : null;
    const prevLidContact = lidJid ? store.contacts?.[lidJid] : null;
    const prevDir = (cleanPhone || lidJid) ? globalDirectory.resolveIdentity(cleanPhone || lidJid) : null;
    const hadPrevName = hasValidContactLabel(prevPhoneContact)
        || hasValidContactLabel(prevLidContact)
        || Boolean(prevDir?.addressbookName || prevDir?.pushName || prevDir?.verifiedName);

    let changed = false;
    const apply = (key, idJid) => {
        if (!store.contacts[key]) {
            store.contacts[key] = { id: idJid };
            changed = true;
        }
        const c = store.contacts[key];
        if (pushName && c.notify !== pushName) {
            c.notify = pushName;
            changed = true;
        }
        if (verifiedBizName && c.verifiedName !== verifiedBizName) {
            c.verifiedName = verifiedBizName;
            changed = true;
        }
        if (resolvedPhoneJid && lidJid) {
            if (!c.lid) { c.lid = lidJid; changed = true; }
            if (!c.phoneNumber) { c.phoneNumber = resolvedPhoneJid; changed = true; }
        }
    };

    if (resolvedPhoneJid) {
        apply(resolvedPhoneJid, resolvedPhoneJid);
        const num = resolvedPhoneJid.split('@')[0];
        if (num) apply(num, resolvedPhoneJid);
    }
    if (lidJid) apply(lidJid, lidJid);

    globalDirectory.upsertIdentity({
        phone: resolvedPhoneJid,
        lid: lidJid,
        pushName: pushName || null,
        verifiedName: verifiedBizName || null,
        isBusiness: Boolean(verifiedBizName)
    });

    const resolvedName = pushName || verifiedBizName;
    if (!options.silent && store._sessionId && !hadPrevName && cleanPhone && resolvedName) {
        sendWebhook(store._sessionId, 'contact.resolved', {
            phone: cleanPhone,
            jid: resolvedPhoneJid,
            lid: lidJid || prevDir?.lid || null,
            name: resolvedName,
            pushName: resolvedName
        });
    }

    return changed;
}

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

async function resyncSessionContacts(sessionId) {
    const sock = getSocket(sessionId);
    if (sock && typeof sock.resyncAppState === 'function') {
        await sock.resyncAppState(ALL_WA_PATCH_NAMES, false);
        return { success: true, message: 'Ressincronização de AppState/contatos disparada.' };
    }
    return { success: false, message: 'Socket não suporta resyncAppState.' };
}

function updateContact(sessionId, { number, name, pushName }) {
    const store = getStore(sessionId);
    const rawNumber = number === null || number === undefined ? '' : String(number);
    const cleanNumber = rawNumber.replace(/[^0-9]/g, '');
    if (!cleanNumber && !rawNumber.includes('@')) return null;
    const jid = rawNumber.includes('@') ? rawNumber : `${cleanNumber}@s.whatsapp.net`;

    if (!store.contacts[jid]) {
        store.contacts[jid] = { id: jid };
    }
    if (name !== undefined) store.contacts[jid].name = name;
    if (pushName !== undefined) store.contacts[jid].notify = pushName;

    if (cleanNumber) {
        if (!store.contacts[cleanNumber]) store.contacts[cleanNumber] = { id: jid };
        if (name !== undefined) store.contacts[cleanNumber].name = name;
        if (pushName !== undefined) store.contacts[cleanNumber].notify = pushName;
    }

    if (store.chats[jid] && name) {
        store.chats[jid].name = name;
    }

    if (store.scheduleStoreSave) {
        store.scheduleStoreSave();
    }

    return store.contacts[jid];
}

/**
 * Saves or updates a contact in the WhatsApp device address book, local store, and global directory.
 */
async function saveContactToWhatsApp(sessionId, { phone, name } = {}) {
    const sock = getSocket(sessionId);
    const store = getStore(sessionId);
    const cleanNumber = String(phone || '').replace(/@.*/g, '').replace(/\D/g, '');
    const cleanName = typeof name === 'string' ? name.trim() : '';

    if (!cleanNumber || !cleanName) {
        throw new Error('Parâmetros "phone" e "name" são obrigatórios.');
    }

    const jid = `${cleanNumber}@s.whatsapp.net`;
    if (typeof sock.addOrEditContact === 'function') {
        await sock.addOrEditContact(jid, { fullName: cleanName });
    }

    if (store) {
        mergeContact(store, { id: jid, name: cleanName, phoneNumber: jid });
        if (store.scheduleStoreSave) {
            store.scheduleStoreSave();
        }
    } else {
        globalDirectory.upsertIdentity({ phone: cleanNumber, addressbookName: cleanName });
    }

    return { success: true, jid, name: cleanName };
}

module.exports = {
    indexLidPair,
    indexGroupParticipants,
    extractVcardsFromMessage,
    hasValidContactLabel,
    mergeContact,
    rememberPushName,
    resyncSessionContacts,
    updateContact,
    findGlobalPushName,
    resolveParticipantIdentity,
    saveContactToWhatsApp
};
