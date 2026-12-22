const { MAX_MESSAGES_PER_CHAT, isIgnoredJid } = require('./state');

// Constrói o índice `Map<msgId, msg>` por chat a partir de `store.messages`.
// Mantém a referência ao objeto original (não copia), então atualizações via
// índice refletem na lista persistida.
function buildMessageIndex(store) {
    const index = new Map();
    const messages = store?.messages || {};
    for (const jid of Object.keys(messages)) {
        const list = messages[jid];
        if (!Array.isArray(list)) continue;
        const chatIndex = new Map();
        for (const msg of list) {
            const id = msg?.key?.id;
            if (id) chatIndex.set(id, msg);
        }
        if (chatIndex.size > 0) index.set(jid, chatIndex);
    }
    store.messageIndex = index;
    return index;
}

function ensureChatIndex(store, jid) {
    if (!store.messageIndex) store.messageIndex = new Map();
    let chatIndex = store.messageIndex.get(jid);
    if (!chatIndex) {
        chatIndex = new Map();
        store.messageIndex.set(jid, chatIndex);
    }
    return chatIndex;
}

// Insere/atualiza uma mensagem respeitando o cap por chat, mantendo o índice
// sincronizado com a lista (inclusive na poda do trim).
function pushMessageWithLimit(store, msg) {
    const jid = msg?.key?.remoteJid;
    if (!jid || isIgnoredJid(jid)) return false;

    if (!store.messages[jid]) store.messages[jid] = [];
    const list = store.messages[jid];
    const msgId = msg.key?.id;
    const chatIndex = ensureChatIndex(store, jid);

    if (msgId) {
        const existing = chatIndex.get(msgId);
        if (existing) {
            // Preserva a identidade do objeto na lista: atualiza in-place.
            Object.assign(existing, msg);
            return true;
        }
        chatIndex.set(msgId, msg);
    }

    list.push(msg);
    if (list.length > MAX_MESSAGES_PER_CHAT) {
        const removed = list.splice(0, list.length - MAX_MESSAGES_PER_CHAT);
        for (const old of removed) {
            const oldId = old?.key?.id;
            if (oldId && chatIndex.get(oldId) === old) chatIndex.delete(oldId);
        }
    }
    return true;
}

// Aplica um update de status por messageId usando o índice (O(1)).
function applyMessageUpdate(store, jid, msgId, update) {
    if (!jid || !msgId || !update) return false;
    const indexed = store.messageIndex?.get(jid)?.get(msgId);
    if (!indexed) return false;
    Object.assign(indexed, update);
    return true;
}

// Busca O(1) por messageId via índice do store, com fallback à lista quando o
// índice não estiver disponível (ex.: store mockado em testes/consumidores).
function getMessageById(store, jid, msgId) {
    if (!store || !jid || !msgId) return undefined;
    const indexed = store.messageIndex?.get(jid)?.get(msgId);
    if (indexed) return indexed;
    const list = store.messages?.[jid];
    if (!Array.isArray(list)) return undefined;
    return list.find((m) => m.key?.id === msgId);
}

module.exports = {
    buildMessageIndex,
    pushMessageWithLimit,
    applyMessageUpdate,
    getMessageById
};
