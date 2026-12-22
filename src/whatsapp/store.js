const globalDirectory = require('../globalDirectory');
const {
    STORE_SAVE_DEBOUNCE_MS,
    MAX_MESSAGES_PER_CHAT,
    isStatusJid,
    isIgnoredJid,
    getCachedGroup,
    setCachedGroup
} = require('./state');
const { markMessageDelivered } = require('./deliveryAck');
const { getPersistedLabels, savePersistedLabels, getPersistedLabelAssocs, savePersistedLabelAssocs, applyLabelAssociation } = require('./persistence');
const { sendWebhook } = require('./webhooks');
const { indexLidPair, indexGroupParticipants, mergeContact, rememberPushName, syncFullAgenda, reconcileFullAgenda } = require('./contacts');
const { onContactsUpsert } = require('./contactsBatch');
const { recordStatusMessage, recordStatusReceipt } = require('./statuses');
const { buildMessageIndex, pushMessageWithLimit, applyMessageUpdate, getMessageById } = require('./storeIndex');
const { logger } = require('../utils/logger');

function bindLabelEvents(ev, store, sessionId) {
    ev.on('labels.edit', (label) => {
        if (label.deleted) {
            delete store.labels[label.id];
        } else {
            store.labels[label.id] = label;
        }
        savePersistedLabels(sessionId, store.labels);
        sendWebhook(sessionId, 'labels.edit', label);
        logger.info('labels.updated', { sessionId, labelId: label.id });
    });

    ev.on('labels.association', ({ type, association }) => {
        const jid = association?.chatId || association?.messageId;
        if (!jid || !association) return;
        // P2-2: aplica em memória e persiste de forma atômica/serializada.
        // Escritas concorrentes são enfileiradas por arquivo (não há last-writer-wins
        // do objeto inteiro: cada evento grava o snapshot corrente já atualizado).
        if (applyLabelAssociation(store.labelAssocs, { type, association })) {
            savePersistedLabelAssocs(sessionId, store.labelAssocs).catch((err) => {
                logger.error('label_assocs.persist_failed', { sessionId, error: err.message });
            });
        }
        sendWebhook(sessionId, 'labels.association', {
            type,
            association,
            chatId: jid,
            labelId: association.labelId,
            labelName: store.labels?.[association.labelId]?.name || ''
        });
    });
}

// Inicializa a store (memória local com snapshot leve em SQLite) para uma sessão específica
function createStore(sessionId, authDb) {
    const snapshot = authDb ? authDb.loadStoreSnapshot() : { chats: {}, contacts: {}, messages: {} };

    for (const jid of Object.keys(snapshot.messages || {})) {
        const list = snapshot.messages[jid];
        if (Array.isArray(list) && list.length > MAX_MESSAGES_PER_CHAT) {
            list.splice(0, list.length - MAX_MESSAGES_PER_CHAT);
        }
    }

    let dirty = false;
    let saveTimer = null;

    const persistSnapshot = () => {
        try {
            authDb.saveStoreSnapshot(store);
        } catch (err) {
            logger.error('store.snapshot_failed', { sessionId, error: err.message });
        }
    };

    const store = {
        _sessionId: sessionId,
        chats: snapshot.chats || {},
        contacts: snapshot.contacts || {},
        messages: snapshot.messages || {},
        messageIndex: new Map(),
        statuses: [],
        statusReceipts: {},
        labels: getPersistedLabels(sessionId),
        labelAssocs: getPersistedLabelAssocs(sessionId),
        isDirty: () => dirty,
        flushSave: () => {
            if (saveTimer) {
                clearTimeout(saveTimer);
                saveTimer = null;
            }
            if (!dirty || !authDb) return;
            dirty = false;
            persistSnapshot();
        },
        scheduleStoreSave: () => {
            if (!authDb) return;
            // Já há um snapshot pendente e o estado está sujo: nada a fazer.
            // Isso evita re-armar o timer a cada evento e reescrever em vão.
            if (dirty && saveTimer) return;
            dirty = true;
            if (saveTimer) return;
            saveTimer = setTimeout(() => {
                saveTimer = null;
                if (!dirty) return;
                dirty = false;
                persistSnapshot();
            }, STORE_SAVE_DEBOUNCE_MS);
            if (typeof saveTimer.unref === 'function') {
                saveTimer.unref();
            }
        },
        bind: (ev) => {
            ev.on('messaging-history.set', ({ chats, contacts, messages, lidPnMappings, isLatest }) => {
                let changed = false;
                for (const m of (lidPnMappings || [])) {
                    if (m) globalDirectory.recordLidMapping(m.lid || m.lidJid, m.pn || m.pnJid || m.phoneNumber);
                }
                for (const chat of (chats || [])) {
                    if (chat?.id && !isIgnoredJid(chat.id)) {
                        store.chats[chat.id] = chat;
                        changed = true;
                    }
                }
                // Fase 4: histórico = sync da agenda com UUID por sessão (a primeira
                // instância de uma sessão descarta a agenda antiga) + reconciliação
                // no último chunk (`isLatest === true`).
                const result = syncFullAgenda(store, contacts || [], { reset: isLatest !== true });
                if (result?.written) changed = true;
                // Chunk final do histórico: reconciliação do lote em andamento.
                if (isLatest === true && reconcileFullAgenda(store)?.written) changed = true;
                for (const msg of (messages || [])) {
                    if (pushMessageWithLimit(store, msg)) changed = true;
                    if (rememberPushName(store, msg)) changed = true;
                }
                if (changed) store.scheduleStoreSave();
            });

            ev.on('messages.upsert', async (m) => {
                const allMessages = Array.isArray(m?.messages) ? m.messages : [];
                // P1-3: sem log de conteúdo/PII (o antigo `[DEBUG-RECV]` imprimia
                // pushName e texto). Só a contagem agregada, em nível debug.
                logger.debug('messages.upsert.received', { sessionId, total: allMessages.length, type: m?.type || null });
                // Statuses desviam para `status.upsert`; o restante segue para
                // `messages.upsert`, como antes.
                const statusMessages = allMessages.filter((msg) => isStatusJid(msg?.key?.remoteJid));
                const regularMessages = allMessages.filter((msg) => !isStatusJid(msg?.key?.remoteJid));

                if (statusMessages.length > 0) {
                    for (const sMsg of statusMessages) {
                        recordStatusMessage(store, sMsg);
                    }
                    sendWebhook(sessionId, 'status.upsert', { type: m.type, messages: statusMessages });
                }

                if (regularMessages.length === 0) {
                    return;
                }

                sendWebhook(sessionId, 'messages.upsert', { ...m, messages: regularMessages });
                let changed = false;

                for (const msg of regularMessages) {
                    const jid = msg.key?.remoteJid;
                    if (!jid || isIgnoredJid(jid)) continue;
                    if (pushMessageWithLimit(store, msg)) changed = true;
                    if (rememberPushName(store, msg)) changed = true;
                }

                if (changed) store.scheduleStoreSave();
            });

            ev.on('messages.update', (m) => {
                sendWebhook(sessionId, 'messages.update', m);
                let changed = false;
                for (const update of (m || [])) {
                    const jid = update.key?.remoteJid;
                    const msgId = update.key?.id;
                    const status = update.update?.status;

                    // Status 3 = DELIVERY_ACK (2 checks), 4 = READ, 5 = PLAYED
                    if (msgId && typeof status === 'number' && status >= 3) {
                        markMessageDelivered(sessionId, msgId);
                    }

                    if (jid && msgId) {
                        if (applyMessageUpdate(store, jid, msgId, update.update)) {
                            changed = true;
                        } else if (store.messages[jid]) {
                            const index = store.messages[jid].findIndex(msg => msg.key?.id === msgId);
                            if (index !== -1) {
                                Object.assign(store.messages[jid][index], update.update);
                                changed = true;
                            }
                        }
                    }
                }
                if (changed) store.scheduleStoreSave();
            });

            ev.on('messages.reaction', (reactions) => {
                for (const r of (reactions || [])) {
                    const keys = [r?.key, r?.reaction?.key];
                    for (const k of keys) {
                        if (!k) continue;
                        const candidates = k.remoteJid?.endsWith('@g.us')
                            ? [k.participant, k.participantAlt]
                            : [k.remoteJid, k.remoteJidAlt, k.participant, k.participantAlt];
                        indexLidPair(candidates);
                    }
                }
            });

            ev.on('message-receipt.update', (m) => {
                sendWebhook(sessionId, 'message-receipt.update', m);
                for (const item of (m || [])) {
                    if (item?.key?.id) {
                        markMessageDelivered(sessionId, item.key.id);
                    }
                    if (isStatusJid(item?.key?.remoteJid) && item?.key?.id) {
                        // P1-3: `recordStatusReceipt` aplica os caps; a poda por
                        // TTL/orfãos roda em `pruneStatuses`.
                        recordStatusReceipt(store, item);
                        sendWebhook(sessionId, 'status.receipt', item);
                    }
                }
            });

            bindLabelEvents(ev, store, sessionId);

            ev.on('chats.upsert', (newChats) => {
                let changed = false;
                for (const chat of (newChats || [])) {
                    if (chat?.id && !isIgnoredJid(chat.id)) {
                        store.chats[chat.id] = chat;
                        changed = true;
                    }
                }
                if (changed) store.scheduleStoreSave();
            });

            ev.on('chats.update', (updates) => {
                let changed = false;
                for (const update of (updates || [])) {
                    if (update?.id && store.chats[update.id]) {
                        Object.assign(store.chats[update.id], update);
                        changed = true;
                    }
                }
                if (changed) store.scheduleStoreSave();
            });

            // Fase 4: `contacts.set` = sync COMPLETO da agenda (UUID por sessão +
            // reconciliação no fim). `contacts.upsert`/`contacts.update` = merges
            // incrementais da agenda, sem reconciliação.
            ev.on('contacts.set', (payload) => {
                const result = syncFullAgenda(store, payload?.contacts || [], { reset: true });
                if (!result || !result.written) return;
                onContactsUpsert(sessionId);
                store.scheduleStoreSave();
            });

            ev.on('contacts.upsert', (newContacts) => {
                let changed = false;
                for (const contact of (newContacts || [])) {
                    if (mergeContact(store, contact)) {
                        changed = true;
                    }
                }
                // P3-2B: invalida o cache curto `jid -> pushName` (contactsBatch).
                if (changed) onContactsUpsert(sessionId);
                if (changed) store.scheduleStoreSave();
            });

            ev.on('contacts.update', (updates) => {
                let changed = false;
                for (const update of (updates || [])) {
                    if (mergeContact(store, update)) {
                        changed = true;
                    }
                }
                if (changed) store.scheduleStoreSave();
            });

            // Fase 4: fim do sync completo (AppState/contatos) → reconciliação do
            // lote em andamento (só se ele gravou ao menos 1 contato válido).
            ev.on('contacts.changed', () => {
                const result = reconcileFullAgenda(store);
                if (result?.written) store.scheduleStoreSave();
            });

            ev.on('lid-mapping.update', (mappings) => {
                const list = Array.isArray(mappings) ? mappings : [mappings];
                for (const m of list) {
                    if (m) {
                        globalDirectory.recordLidMapping(m.lid || m.lidJid, m.pn || m.pnJid || m.phoneNumber);
                    }
                }
            });

            ev.on('groups.upsert', (groups) => {
                for (const group of (groups || [])) {
                    setCachedGroup(sessionId, group);
                    indexGroupParticipants(group?.participants);
                }
            });

            ev.on('groups.update', (updates) => {
                for (const update of (updates || [])) {
                    if (!update?.id) continue;
                    const cached = getCachedGroup(sessionId, update.id);
                    if (cached) {
                        setCachedGroup(sessionId, { ...cached, ...update });
                    }
                    indexGroupParticipants(update?.participants);
                }
            });

            ev.on('group-participants.update', ({ participants }) => {
                indexGroupParticipants(participants);
            });
        }
    };

    // Índice msgId -> msg por chat: elimina a busca linear em getMessage e nas
    // atualizações. Construído a partir do snapshot já podado.
    buildMessageIndex(store);

    // Backfill: sincroniza contatos já salvos na sessão para o diretório global
    const seenContactIds = new Set();
    let contactsSynced = 0;
    for (const c of Object.values(store.contacts || {})) {
        if (!c?.id || seenContactIds.has(c.id)) continue;
        seenContactIds.add(c.id);
        mergeContact(store, c, { silent: true });
        contactsSynced++;
    }

    // Backfill: extrai pushNames, vCards e mapeamentos LID<->PN das mensagens já persistidas (inclusive grupos)
    let backfilled = 0;
    for (const list of Object.values(store.messages || {})) {
        if (!Array.isArray(list)) continue;
        for (const msg of list) {
            if (rememberPushName(store, msg, { silent: true })) backfilled++;
        }
    }
    if (backfilled > 0 || contactsSynced > 0) {
        logger.info('store.backfill', { sessionId, contactsSynced, pushNamesUpdated: backfilled });
        if (backfilled > 0) store.scheduleStoreSave();
    }

    return store;
}

module.exports = {
    pushMessageWithLimit,
    getMessageById,
    createStore
};
