'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const _ROOT = path.join(__dirname, '..');

// =====================================================================
// REGRA CRÍTICA DE SEGURANÇA
// Injeta mocks em require.cache ANTES de carregar qualquer módulo de
// src/whatsapp/* para que nada toque em global_directory.db, webhooks.json,
// session_settings.json ou labels_*.json reais.
// =====================================================================

const globalDirectoryPath = require.resolve('../src/globalDirectory');
const webhooksPath = require.resolve('../src/whatsapp/webhooks');

const globalDirectoryMock = {
    normalizePhone(value) {
        if (!value) return null;
        const clean = String(value).replace(/@.*/g, '').replace(/\D/g, '');
        return clean || null;
    },
    normalizeLid(value) {
        if (!value) return null;
        const str = String(value);
        return str.includes('@lid') ? str : null;
    },
    last8(value) {
        const clean = String(value || '').replace(/\D/g, '');
        return clean.length >= 8 ? clean.slice(-8) : clean;
    },
    isInvalidName(value) {
        if (!value) return true;
        const normalized = String(value).trim().toLowerCase();
        return !normalized || ['você', 'sem nome', '-', 'null', 'undefined'].includes(normalized);
    },
    isSelfContamination() { return false; },
    getSessionContact() { return null; },
    recordLidMapping() {},
    resolvePhoneFromLid() { return null; },
    resolveLidFromPhone() { return null; },
    upsertIdentity() {},
    bulkSyncCrm() {},
    resolveIdentity() { return null; },
    searchIdentities() { return []; },
    getStats() { return {}; }
};

const webhookCalls = [];
const webhooksMock = {
    sendWebhook(sessionId, event, data) {
        webhookCalls.push({ sessionId, event, data });
    }
};

require.cache[globalDirectoryPath] = {
    id: globalDirectoryPath,
    filename: globalDirectoryPath,
    loaded: true,
    exports: globalDirectoryMock
};
require.cache[webhooksPath] = {
    id: webhooksPath,
    filename: webhooksPath,
    loaded: true,
    exports: webhooksMock
};

// Só agora é seguro carregar os módulos de src/whatsapp/*.
const state = require('../src/whatsapp/state');

// Isola o diretório base ANTES de carregar `persistence`/`store`, que capturam
// `BASE_DIR` no carregamento do módulo. Garante que labels/labelAssocs de teste
// nunca vão para o repositório real.
const ISOLATED_BASE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'baileys-wa-modules-'));
state.BASE_DIR = ISOLATED_BASE_DIR;
state.WEBHOOKS_FILE = path.join(ISOLATED_BASE_DIR, 'webhooks.json');
state.SESSION_SETTINGS_FILE = path.join(ISOLATED_BASE_DIR, 'session_settings.json');

const deliveryAck = require('../src/whatsapp/deliveryAck');
const statuses = require('../src/whatsapp/statuses');
const messages = require('../src/whatsapp/messages');
const contacts = require('../src/whatsapp/contacts');
const identities = require('../src/whatsapp/identities');
const storeModule = require('../src/whatsapp/store');

test.after(async () => {
    for (const key of Object.keys(state.sessions)) delete state.sessions[key];
    // Aguarda escritas atômicas em segundo plano (labelAssocs é fire-and-forget)
    // concluírem antes de remover o diretório temporário.
    const { getPendingWriteCount } = require('../src/utils/atomicWrite');
    for (let i = 0; i < 50 && getPendingWriteCount() > 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    try { fs.rmSync(ISOLATED_BASE_DIR, { recursive: true, force: true }); } catch (_) {}
});

const TEST_SESSION = '__test_checkpoint_session__';

function makeAuthDbMock() {
    const calls = { loadStoreSnapshot: 0, saveStoreSnapshot: 0, snapshots: [] };
    return {
        calls,
        loadStoreSnapshot() {
            calls.loadStoreSnapshot++;
            return { chats: {}, contacts: {}, messages: {} };
        },
        saveStoreSnapshot(store) {
            calls.saveStoreSnapshot++;
            calls.snapshots.push(store);
        }
    };
}

function makeStore(overrides = {}) {
    return {
        contacts: {},
        chats: {},
        messages: {},
        statuses: [],
        statusReceipts: {},
        labels: {},
        labelAssocs: {},
        _sessionId: TEST_SESSION,
        ...overrides
    };
}

test('deliveryAck: waitForDeliveryAck resolve true ao marcar entrega', async () => {
    const key = `${TEST_SESSION}:msg-delivered`;
    const pending = deliveryAck.waitForDeliveryAck(TEST_SESSION, 'msg-delivered', 1000);
    deliveryAck.markMessageDelivered(TEST_SESSION, 'msg-delivered');
    assert.equal(await pending, true);
    assert.ok(state.deliveredMessageIds.has(key));
    state.deliveredMessageIds.delete(key);
});

test('deliveryAck: waitForDeliveryAck resolve false no timeout', async () => {
    const started = Date.now();
    const result = await deliveryAck.waitForDeliveryAck(TEST_SESSION, 'msg-timeout', 50);
    const elapsed = Date.now() - started;
    assert.equal(result, false);
    assert.ok(elapsed >= 40, `timeout cedo demais (${elapsed}ms)`);
    assert.ok(!state.pendingDeliveryAcks.has(`${TEST_SESSION}:msg-timeout`));
});

test('store: createStore + bind processa eventos e flushSave persiste no mock', () => {
    const authDb = makeAuthDbMock();
    const store = storeModule.createStore(TEST_SESSION, authDb);
    const ev = new EventEmitter();
    store.bind(ev);

    const jid = '5511999999999@s.whatsapp.net';
    ev.emit('messages.upsert', {
        type: 'notify',
        messages: [{ key: { id: 'm1', remoteJid: jid, fromMe: false }, message: { conversation: 'oi' }, pushName: 'Fulano' }]
    });
    assert.ok(store.messages[jid], 'mensagem deve entrar no store');
    assert.equal(store.messages[jid].length, 1);

    const ackKey = `${TEST_SESSION}:m1`;
    ev.emit('messages.update', [{ key: { id: 'm1', remoteJid: jid }, update: { status: 3 } }]);
    assert.ok(state.deliveredMessageIds.has(ackKey), 'status 3 deve acionar delivery ack');
    state.deliveredMessageIds.delete(ackKey);

    ev.emit('contacts.upsert', [{ id: jid, notify: 'Fulano' }]);
    assert.ok(store.contacts[jid], 'contato deve entrar no store');

    ev.emit('chats.upsert', [{ id: jid, name: 'Chat Teste' }]);
    assert.equal(store.chats[jid]?.name, 'Chat Teste');

    ev.emit('labels.association', { type: 'add', association: { chatId: jid, labelId: 'label-1' } });
    assert.deepEqual(store.labelAssocs[jid], ['label-1']);

    store.flushSave();
    assert.ok(authDb.calls.saveStoreSnapshot >= 1, 'flushSave deve chamar saveStoreSnapshot no mock');
});

test('statuses: recordStatusMessage, recordStatusReceipt e pruneStatuses', () => {
    const store = makeStore();

    const recorded = statuses.recordStatusMessage(store, {
        key: { id: 'status-1', remoteJid: 'status@broadcast', participant: '5511999999999@s.whatsapp.net' },
        message: { conversation: 'meu status' },
        messageTimestamp: Math.floor(Date.now() / 1000)
    });
    assert.equal(recorded, true);
    assert.equal(store.statuses.length, 1);
    assert.equal(store.statuses[0].type, 'text');

    const receipt = statuses.recordStatusReceipt(store, {
        key: { id: 'status-1', remoteJid: 'status@broadcast' },
        receipt: { userJid: '5511888888888@s.whatsapp.net', readTimestamp: 123 }
    });
    assert.equal(receipt, true);
    assert.equal(store.statusReceipts['status-1'].length, 1);

    const oldTs = Math.floor((Date.now() - state.STATUS_TTL_MS - 60000) / 1000);
    store.statuses.push({ id: 'status-old', timestamp: oldTs });
    statuses.pruneStatuses(store);
    assert.ok(!store.statuses.some((s) => s.id === 'status-old'), 'status expirado deve ser removido');
    assert.ok(store.statuses.some((s) => s.id === 'status-1'), 'status recente deve permanecer');
});

test('messages: findChatMessagesByPhone e getMessageMetadata com sessão mockada', () => {
    const jid = '5511999999999@s.whatsapp.net';
    state.sessions[TEST_SESSION] = {
        store: makeStore({
            messages: {
                [jid]: [
                    { key: { id: 'a1', remoteJid: jid }, message: { imageMessage: { mimetype: 'image/png' } } }
                ]
            }
        }),
        sock: {}
    };

    const found = messages.findChatMessagesByPhone(TEST_SESSION, '5511999999999');
    assert.equal(found.length, 1);
    assert.equal(found[0].key.id, 'a1');

    const meta = messages.getMessageMetadata(TEST_SESSION, 'a1');
    assert.equal(meta.mimetype, 'image/png');

    const missing = messages.getMessageMetadata(TEST_SESSION, 'inexistente');
    assert.deepEqual(missing, { mimetype: null, fileName: null });
});

test('contacts/identities: updateContact e findGlobalPushName com sessão mockada', () => {
    const jid = '5511999999999@s.whatsapp.net';
    state.sessions[TEST_SESSION] = {
        store: makeStore({ chats: { [jid]: { id: jid } } }),
        sock: {}
    };

    const updated = contacts.updateContact(TEST_SESSION, {
        number: '5511999999999',
        name: 'Contato Teste',
        pushName: 'Apelido'
    });
    assert.equal(updated.name, 'Contato Teste');
    assert.equal(updated.notify, 'Apelido');
    assert.equal(state.sessions[TEST_SESSION].store.contacts['5511999999999'].name, 'Contato Teste');

    state.sessions[TEST_SESSION].store.contacts[jid] = { id: jid, notify: 'Push Name Global' };
    const pushName = identities.findGlobalPushName('5511999999999', null);
    assert.equal(pushName, 'Push Name Global');
});

test.after(() => {
    delete state.sessions[TEST_SESSION];
});
