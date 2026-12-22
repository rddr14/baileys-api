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
 *
 * Fase 5 (leitura-deterministica): o nome exibido sai SOMENTE do helper único
 * `resolveDisplayName` (`src/directoryDisplayName.js`, reexportado por
 * `whatsapp/identities.js`), com `session_contacts` da sessão (TTL no SQL) e
 * sem cascata paralela de prioridade.
 */

const { resolveDisplayName, toSessionDirView, toGlobalDirView } = require('../directoryDisplayName');

/** Último pushName de uma mensagem recebida (!fromMe) no histórico do chat. */
function lastInboundPushName(messagesForJid) {
    if (!Array.isArray(messagesForJid)) return null;
    for (let i = messagesForJid.length - 1; i >= 0; i--) {
        const msg = messagesForJid[i];
        if (!msg?.key?.fromMe && msg.pushName) return msg.pushName;
    }
    return null;
}

/**
 * Nome MANUAL do contato em memória (`contacts[].name`).
 *
 * Fase 5: `notify` (pushName) NÃO entra aqui — ele ocupa o slot próprio da
 * ordem única (`sessionContact.notify`). O `notify` só vale como fallback
 * legado de exibição quando não existe `name` (ver `resolveStoreName`).
 */
function resolveContactManualName(contact) {
    return contact?.name || null;
}

/** Nome "de exibição" a partir do store (contacts → chats). */
function resolveStoreName(store, jid, cleanNumber) {
    const contact = store?.contacts?.[jid] || (cleanNumber ? store?.contacts?.[cleanNumber] : null);
    const manual = resolveContactManualName(contact);
    if (manual) return manual;
    const chat = store?.chats?.[jid];
    if (chat) return chat.name || null;
    return null;
}

/**
 * pushName a partir do store.
 * Prioriza `contacts[jid].notify`, depois `contacts[cleanNumber].notify`
 * (fallback), depois a última mensagem inbound e por fim `chats[jid].pushName`.
 *
 * Retrocompatível: `cleanNumber` é opcional (chamadas com 2 argumentos).
 */
function resolveStoreNotify(store, jid, cleanNumber) {
    const contact = store?.contacts?.[jid]
        || (cleanNumber ? store?.contacts?.[cleanNumber] : null);
    return contact?.notify || null;
}

function resolveStorePushName(store, jid, cleanNumber) {
    let pushName = resolveStoreNotify(store, jid, cleanNumber);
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
function resolveContactIdentity(whatsapp, store, check, cleanNumber, options = {}) {
    const jid = check?.jid;
    const normalizedNumber = cleanNumber || null;
    const contact = store?.contacts?.[jid]
        || (normalizedNumber ? store?.contacts?.[normalizedNumber] : null)
        || null;

    const notify = resolveStoreNotify(store, jid, cleanNumber);

    let pushName = resolveStorePushName(store, jid, cleanNumber);
    if (!pushName && typeof whatsapp?.findGlobalPushName === 'function') {
        pushName = whatsapp.findGlobalPushName(jid) || null;
    }

    const directory = whatsapp?.globalDirectory;
    const hasDirectory = directory && typeof directory.resolveIdentity === 'function';
    const sessionId = options?.sessionId || null;
    const identity = hasDirectory
        ? (sessionId
            ? (directory.resolveIdentity(jid, { sessionId })
                || directory.resolveIdentity(cleanNumber, { sessionId })
                || null)
            : (directory.resolveIdentity(jid) || directory.resolveIdentity(cleanNumber) || null))
        : null;

    // Fase 5: ordem ÚNICA de nomes (sem cascata paralela store → diretório).
    // `identity` já é o snapshot mesclado da sessão (`session_contacts` + TTL +
    // fatos globais); a store em memória entra só nos slots `name`/`notify`.
    // `resolveStoreName` preserva o contrato legado contacts.name → chats.name.
    const name = resolveDisplayName({
        sessionContact: { name: resolveStoreName(store, jid, cleanNumber), notify },
        sessionDir: hasDirectory ? toSessionDirView(identity) : null,
        globalDir: hasDirectory ? toGlobalDirView(identity) : null
    });

    return {
        jid,
        name,
        pushName: pushName || identity?.pushName || name || null,
        lid: check?.lid || contact?.lid || identity?.lid || null,
        identity,
        contact
    };
}

module.exports = {
    lastInboundPushName,
    resolveStoreName,
    resolveStoreNotify,
    resolveStorePushName,
    resolveContactIdentity
};
