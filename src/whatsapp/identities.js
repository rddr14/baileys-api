const globalDirectory = require('../globalDirectory');
const { sessions, normalizeUserJid } = require('./state');
const { findGlobalPushNameFast } = require('./contactsBatch');

function getStore(sessionId) {
    if (!sessions[sessionId]) return null;
    return sessions[sessionId].store;
}

/**
 * Resolve o pushName de um número/JID/LID olhando o diretório global (match em
 * lote) e um resumo em memória por sessão (P1-3). Substitui a varredura por JID
 * de todas as mensagens/contatos — O(sessões) por chamada, sem O(n²).
 * Mesma assinatura e mesmo contrato de retorno (`string | null`).
 */
function findGlobalPushName(phoneOrJidOrLid, excludeSessionId = null) {
    if (!phoneOrJidOrLid) return null;
    try {
        return findGlobalPushNameFast(phoneOrJidOrLid, excludeSessionId) || null;
    } catch (_) {
        // Nunca derruba o chamador (rotas de perfil/contatos).
        return null;
    }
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
