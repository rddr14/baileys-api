const globalDirectory = require('../globalDirectory');
const { sessions, normalizeUserJid } = require('./state');

function getStore(sessionId) {
    if (!sessions[sessionId]) return null;
    return sessions[sessionId].store;
}

function findGlobalPushName(phoneOrJidOrLid, excludeSessionId = null) {
    if (!phoneOrJidOrLid) return null;

    const resolved = globalDirectory.resolveIdentity(phoneOrJidOrLid);
    if (resolved?.pushName || resolved?.name) {
        return resolved.pushName || resolved.name;
    }

    const rawStr = String(phoneOrJidOrLid);
    if (rawStr.includes('@lid')) {
        const lidKey = globalDirectory.normalizeLid(rawStr) || rawStr;
        for (const [sessId, sess] of Object.entries(sessions)) {
            if (sessId === excludeSessionId) continue;
            const c = sess?.store?.contacts?.[lidKey];
            if (c?.notify && !globalDirectory.isInvalidName(c.notify)) return c.notify;
            if (c?.name && !globalDirectory.isInvalidName(c.name)) return c.name;
        }
        return null;
    }

    const cleanNumber = rawStr.replace(/@.*/g, '').replace(/[^0-9]/g, '');
    if (!cleanNumber) return null;
    const jid = `${cleanNumber}@s.whatsapp.net`;
    const last8 = cleanNumber.length >= 8 ? cleanNumber.slice(-8) : cleanNumber;

    // 1. Verifica se alguma sessão conectada é do próprio dono deste número
    for (const [, sess] of Object.entries(sessions)) {
        const creds = sess?.sock?.authState?.creds;
        const me = creds?.me;
        if (me?.name) {
            const mePhone = me.id ? me.id.split(':')[0].split('@')[0] : '';
            if (mePhone === cleanNumber || (mePhone.length >= 8 && cleanNumber.length >= 8 && mePhone.slice(-8) === last8)) {
                return me.name;
            }
        }
    }

    // 2. Procura nas outras sessões ativas (mensagens recebidas com pushName ou contatos)
    for (const [sessId, sess] of Object.entries(sessions)) {
        if (sessId === excludeSessionId) continue;
        const store = sess?.store;
        if (!store) continue;

        // Verifica mensagens recebidas deste número
        for (const targetKey of [jid, cleanNumber]) {
            const msgs = store.messages?.[targetKey];
            if (msgs && Array.isArray(msgs)) {
                for (let i = msgs.length - 1; i >= 0; i--) {
                    if (!msgs[i].key?.fromMe && msgs[i].pushName && !globalDirectory.isInvalidName(msgs[i].pushName)) {
                        return msgs[i].pushName;
                    }
                }
            }
        }

        // Verifica contatos das outras sessões
        for (const targetKey of [jid, cleanNumber]) {
            const c = store.contacts?.[targetKey];
            if (c?.notify && c.notify !== c.name && !globalDirectory.isInvalidName(c.notify)) {
                return c.notify;
            }
            if (c?.name && !globalDirectory.isInvalidName(c.name)) {
                return c.name;
            }
        }
    }

    return null;
}

/**
 * Resolves full participant identity (PN, LID, session contact, global directory & CRM).
 */
async function resolveParticipantIdentity(sessionId, p) {
    const participant = typeof p === 'string' ? { id: p } : (p || {});
    const sock = sessions[sessionId]?.sock || null;
    const store = getStore(sessionId);

    let lid = globalDirectory.normalizeLid(participant.id)
        || globalDirectory.normalizeLid(participant.lid)
        || null;

    let phoneJid = null;
    if (typeof participant.phoneNumber === 'string' && participant.phoneNumber.endsWith('@s.whatsapp.net')) {
        phoneJid = normalizeUserJid(participant.phoneNumber);
    } else if (typeof participant.id === 'string' && participant.id.endsWith('@s.whatsapp.net')) {
        phoneJid = normalizeUserJid(participant.id);
    } else if (participant.phoneNumber) {
        const cleanFromField = globalDirectory.normalizePhone(participant.phoneNumber);
        if (cleanFromField) phoneJid = `${cleanFromField}@s.whatsapp.net`;
    }

    if (lid && phoneJid) {
        globalDirectory.recordLidMapping(lid, phoneJid);
    } else if (lid && !phoneJid) {
        const mapped = globalDirectory.resolvePhoneFromLid(lid);
        if (mapped?.jid) {
            phoneJid = mapped.jid;
        } else if (sock?.signalRepository?.lidMapping?.getPNForLID) {
            try {
                const pn = await sock.signalRepository.lidMapping.getPNForLID(lid);
                const cleanPn = globalDirectory.normalizePhone(pn);
                if (cleanPn) {
                    phoneJid = `${cleanPn}@s.whatsapp.net`;
                    globalDirectory.recordLidMapping(lid, phoneJid);
                }
            } catch (_) {}
        }
    }

    const cleanPhone = globalDirectory.normalizePhone(phoneJid) || null;
    const dir = globalDirectory.resolveIdentity(phoneJid || lid);

    const contactsMap = store?.contacts || {};
    const phoneContact = (phoneJid && contactsMap[phoneJid]) || (cleanPhone && contactsMap[cleanPhone]) || null;
    const lidContact = (lid && contactsMap[lid]) || null;
    const sessionContact = (phoneContact || lidContact) ? {
        name: phoneContact?.name || lidContact?.name || null,
        notify: phoneContact?.notify || lidContact?.notify || null,
        verifiedName: phoneContact?.verifiedName || lidContact?.verifiedName || null
    } : null;

    return {
        id: phoneJid || participant.id,
        jid: phoneJid || participant.id,
        lid: lid || dir?.lid || null,
        phoneNumber: cleanPhone || dir?.phone || null,
        name: sessionContact?.name || dir?.name || sessionContact?.notify || null,
        pushName: sessionContact?.notify || dir?.pushName || sessionContact?.name || dir?.name || null,
        pushname: sessionContact?.notify || dir?.pushName || sessionContact?.name || dir?.name || null,
        verifiedName: sessionContact?.verifiedName || dir?.verifiedName || null,
        crmName: dir?.crmName || null,
        crmContext: dir?.crmContext || null,
        isBusiness: Boolean(dir?.isBusiness),
        isMyContact: Boolean(sessionContact?.name || dir?.addressbookName),
        admin: participant.admin || null,
        isAdmin: participant.admin === 'admin' || participant.admin === 'superadmin',
        isSuperAdmin: participant.admin === 'superadmin'
    };
}

module.exports = {
    findGlobalPushName,
    resolveParticipantIdentity
};
