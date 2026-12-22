const { ALL_WA_PATCH_NAMES } = require('@whiskeysockets/baileys');
const globalDirectory = require('../globalDirectory');
const { sessions, isIgnoredJid, normalizeUserJid, unwrapBaileysMessageContent } = require('./state');
const { sendWebhook } = require('./webhooks');
const { findGlobalPushName, resolveParticipantIdentity } = require('./identities');
const {
    getSessionSelf,
    collectVcardsFromMessage,
    reconcileFullSync,
    rememberPushName: captureRememberPushName,
    createFullAgendaSession
} = require('./contactCapture');

// Fase 4: estado do sync completo da agenda por sessão (UUID do lote + nomes).
const fullAgendaSessions = new Map();
function getFullAgendaSession(sessionId) {
    if (!fullAgendaSessions.has(sessionId)) fullAgendaSessions.set(sessionId, createFullAgendaSession());
    return fullAgendaSessions.get(sessionId);
}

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

/**
 * Extrai vCards da mensagem e grava apenas nomes privados da sessão, pareando
 * `FN` com o telefone do MESMO bloco `BEGIN:VCARD...END:VCARD` (nunca o
 * `remoteJid` do chat). Blocos ambíguos são descartados.
 */
function extractVcardsFromMessage(message, store = null) {
    if (!message || typeof message !== 'object') return [];
    const self = getSessionSelf(store);
    return collectVcardsFromMessage(globalDirectory, message, {
        sessionId: store?._sessionId,
        sessionOwnPhone: self.sessionOwnPhone,
        sessionOwnName: self.sessionOwnName,
        unwrap: unwrapBaileysMessageContent
    });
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
// `incoming.notify` vindo de mensagem `fromMe` é o pushName do DONO (não do
// destinatário) e é descartado pelo chamador antes de chegar aqui.
function mergeContact(store, incoming, options = {}) {
    if (!store || !incoming?.id || isIgnoredJid(incoming.id) || incoming.id.endsWith('@g.us')) {
        return false;
    }

    const self = getSessionSelf(store);
    const lid = globalDirectory.normalizeLid(incoming.lid) || globalDirectory.normalizeLid(incoming.id);
    let phone = globalDirectory.normalizePhone(incoming.phoneNumber) || globalDirectory.normalizePhone(incoming.id);
    if (!phone && lid) {
        const mapped = globalDirectory.resolvePhoneFromLid(lid);
        if (mapped?.phone) phone = mapped.phone;
    }

    // Auto-contaminação: o nome do dono da sessão NUNCA é gravado em terceiros.
    const isOwnName = (value) => Boolean(value) && globalDirectory.isSelfContamination({
        targetPhone: phone,
        candidateName: value,
        sessionOwnPhone: self.sessionOwnPhone,
        sessionOwnName: self.sessionOwnName
    });
    const name = isOwnName(incoming.name) ? null : incoming.name;
    const notify = isOwnName(incoming.notify) ? null : incoming.notify;
    // `fromMe`: `notify` é o pushName do DONO da conta, nunca do destinatário.
    const safeNotify = options.fromMe === true ? null : notify;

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
            let val = incoming[field];
            if (field === 'name') val = name;
            if (field === 'notify') val = options.fromMe === true ? null : notify;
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
            addressbookName: name,
            pushName: safeNotify,
            verifiedName: incoming.verifiedName,
            sourceSession: store._sessionId,
            sourceType: 'agenda',
            ttlDays: 30,
            syncBatchId: options.syncBatchId
        });
    }

    const incomingName = !globalDirectory.isInvalidName(name) ? name.trim() : null;
    const incomingNotify = !globalDirectory.isInvalidName(safeNotify) ? safeNotify.trim() : null;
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

/**
 * Sync COMPLETO da agenda (`contacts.set`/`messaging-history.set`): lote com
 * `crypto.randomUUID()`, contatos válidos gravados com `source_type = 'agenda'`
 * e `reconcileSessionAgenda` ao final (somente se o lote não estiver vazio).
 *
 * @returns {{batchId:string, written:number, reconciled:number|string}|null}
 */
function syncFullAgenda(store, contacts, options = {}) {
    if (!store?._sessionId) return null;
    const full = getFullAgendaSession(store._sessionId);
    if (options.reset) full.reset();
    const valid = [];
    for (const contact of Array.isArray(contacts) ? contacts : []) {
        if (!contact?.id || isIgnoredJid(contact.id) || contact.id.endsWith('@g.us')) continue;
        if (!hasValidContactLabel(contact)) continue;
        mergeContact(store, contact, { fromMe: options.fromMe === true });
        const name = [contact.name, contact.notify, contact.verifiedName]
            .find((value) => !globalDirectory.isInvalidName(value));
        if (name) valid.push({ id: contact.id, name: name.trim() });
    }
    return full.ingest(globalDirectory, store._sessionId, valid);
}

/** Reconciliação final do lote em andamento (sem reiniciar a instância). */
function reconcileFullAgenda(store) {
    if (!store?._sessionId) return null;
    const full = getFullAgendaSession(store._sessionId);
    if (!full.batchId || !full.names.size) return null;
    return reconcileFullSync(
        globalDirectory,
        store._sessionId,
        Array.from(full.names, ([id, name]) => ({ id, name })),
        (contact, batch) => {
            mergeContact(store, { id: contact.id, name: contact.name }, { syncBatchId: batch, silent: true });
            return true;
        }
    );
}

// Salva o pushName (nome público do WhatsApp) do remetente em store.contacts[].notify e no diretório global.
// Funciona para chats privados e grupos. NUNCA altera contact.name (nome da agenda).
// Fase 4: delega o parse/bloqueios a `contactCapture` (fromMe + auto-contaminação)
// e injeta o caminho único de escrita na store (`applyPushName`).
function rememberPushName(store, msg, options = {}) {
    return captureRememberPushName(store, msg, options, {
        isIgnoredJid,
        indexLidPair,
        extractVcards: (message, targetStore) => extractVcardsFromMessage(message, targetStore),
        resolvePhoneFromLid: (lid) => globalDirectory.resolvePhoneFromLid(lid),
        recordLidMapping: (lid, phone) => globalDirectory.recordLidMapping(lid, phone),
        mergePushName: (targetStore, payload) => applyPushName(targetStore, payload, options)
    });
}

function applyPushName(store, payload, options = {}) {
    const { cleanPhone, lidJid, pushName, verifiedBizName } = payload;
    const resolvedPhoneJid = payload.remoteJid;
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
        isBusiness: Boolean(verifiedBizName),
        sourceSession: store._sessionId,
        sourceType: 'message',
        ttlDays: 30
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

    // Fase 4: contato salvo manualmente na sessão atual
    // (`session_contacts`, `source_type = 'manual'`, `expires_at = NULL`).
    const savedPhone = globalDirectory.upsertIdentity({
        phone: cleanNumber,
        addressbookName: cleanName,
        sourceSession: sessionId,
        sourceType: 'manual',
        ttlDays: null
    });

    if (store) {
        mergeContact(store, { id: jid, name: cleanName, phoneNumber: jid });
        if (store.scheduleStoreSave) {
            store.scheduleStoreSave();
        }
    }

    return { success: true, jid, name: cleanName, phone: savedPhone || cleanNumber };
}

module.exports = {
    indexLidPair,
    indexGroupParticipants,
    extractVcardsFromMessage,
    hasValidContactLabel,
    mergeContact,
    rememberPushName,
    syncFullAgenda,
    reconcileFullAgenda,
    getFullAgendaSession,
    resyncSessionContacts,
    updateContact,
    findGlobalPushName,
    resolveParticipantIdentity,
    saveContactToWhatsApp
};
