'use strict';

/**
 * Service de identidade/contato (P2-3).
 *
 * As rotas nativas (`GET /:sessionId/profile/:phone`) e Evolution
 * (`POST /chat/whatsappNumbers/:instance`) duplicavam a mesma cascata de
 * descoberta de nome/pushName: store.contacts → store.chats → última mensagem
 * recebida → diretório global. Este módulo concentra essa cascata.
 *
 * O service não lê o socket (onWhatsApp/profPic/status) nem serializa HTTP:
 * recebe `check` e `store` já disponíveis e devolve um objeto neutro. Cada
 * adaptador continua responsável pelas chamadas específicas (foto, recado) e
 * pelo formato de resposta de sua API.
 */

/** Último pushName de uma mensagem recebida (!fromMe) no histórico do chat. */
function lastInboundPushName(messagesForJid) {
    if (!Array.isArray(messagesForJid)) return null;
    for (let i = messagesForJid.length - 1; i >= 0; i--) {
        const msg = messagesForJid[i];
        if (!msg?.key?.fromMe && msg.pushName) return msg.pushName;
    }
    return null;
}

/** Nome "de exibição" a partir do store (contacts → chats). */
function resolveStoreName(store, jid, cleanNumber) {
    const contact = store?.contacts?.[jid] || (cleanNumber ? store?.contacts?.[cleanNumber] : null);
    if (contact && (contact.name || contact.notify || contact.verifiedName)) {
        return contact.name || contact.notify || contact.verifiedName;
    }
    const chat = store?.chats?.[jid];
    if (chat) return chat.name || chat.pushName || null;
    return null;
}

/**
 * pushName a partir do store.
 * Prioriza `contacts[jid].notify`, depois `contacts[cleanNumber].notify`
 * (fallback), depois a última mensagem inbound e por fim `chats[jid].pushName`.
 *
 * Retrocompatível: `cleanNumber` é opcional (chamadas com 2 argumentos).
 */
function resolveStorePushName(store, jid, cleanNumber) {
    const contact = store?.contacts?.[jid]
        || (cleanNumber ? store?.contacts?.[cleanNumber] : null);
    let pushName = contact?.notify || null;
    if (!pushName && cleanNumber) {
        pushName = store?.contacts?.[cleanNumber]?.notify || null;
    }
    if (!pushName) pushName = lastInboundPushName(store?.messages?.[jid]);
    if (!pushName && store?.chats?.[jid]) pushName = store.chats[jid].pushName || null;
    return pushName;
}

/**
 * Resolve identidade completa de um JID já confirmado no WhatsApp.
 *
 * @param {object} whatsapp   fachada injetada (usa `findGlobalPushName` + `globalDirectory`)
 * @param {object} store      store da sessão
 * @param {{ jid: string, lid?: string }} check  resultado de onWhatsApp
 * @param {string} cleanNumber dígitos normalizados do número consultado
 * @returns {{ jid, name, pushName, lid, identity, contact }}
 */
function resolveContactIdentity(whatsapp, store, check, cleanNumber) {
    const jid = check?.jid;
    const normalizedNumber = cleanNumber || null;
    const contact = store?.contacts?.[jid]
        || (normalizedNumber ? store?.contacts?.[normalizedNumber] : null)
        || null;

    const name = resolveStoreName(store, jid, cleanNumber);

    let pushName = resolveStorePushName(store, jid, cleanNumber);
    if (!pushName && typeof whatsapp?.findGlobalPushName === 'function') {
        pushName = whatsapp.findGlobalPushName(jid) || null;
    }

    const directory = whatsapp?.globalDirectory;
    const identity = directory && typeof directory.resolveIdentity === 'function'
        ? (directory.resolveIdentity(jid) || directory.resolveIdentity(cleanNumber) || null)
        : null;

    return {
        jid,
        name: name || identity?.name || pushName || null,
        pushName: pushName || identity?.pushName || name || null,
        lid: check?.lid || contact?.lid || identity?.lid || null,
        identity,
        contact
    };
}

module.exports = {
    lastInboundPushName,
    resolveStoreName,
    resolveStorePushName,
    resolveContactIdentity
};
