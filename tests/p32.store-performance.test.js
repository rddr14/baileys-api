'use strict';

/**
 * Testes da fase P3-2A (performance do store).
 *
 * Isolamento TOTAL:
 * - `better-sqlite3` interceptado para banco em memória ANTES de qualquer
 *   require de `src/` (nunca toca em arquivos `.db*` reais).
 * - `BASE_DIR`/webhooks/settings vão para `os.tmpdir()`, removidos no `after`.
 * - Sessões são mocks em memória; nenhuma conexão real ao WhatsApp.
 *
 * Cobre: índice `Map<msgId, msg>` por chat (getMessageById, pushMessageWithLimit,
 * messages.update e trim) e o controle de `dirty` (evita reescrita desnecessária).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// ---------------------------------------------------------------------
// 1. Isolamento (antes de qualquer require de src/).
// ---------------------------------------------------------------------
const sqliteEntry = require.resolve('better-sqlite3');
const BetterSqlite3 = require('better-sqlite3');
function InMemoryDatabase() {
    return new BetterSqlite3(':memory:');
}
InMemoryDatabase.prototype = BetterSqlite3.prototype;
require.cache[sqliteEntry] = {
    id: sqliteEntry,
    filename: sqliteEntry,
    loaded: true,
    exports: InMemoryDatabase
};

const tmpDirs = [];
function makeTmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
}

process.env.LOG_LEVEL = 'silent';
process.env.NODE_ENV = 'test';

const state = require('../src/whatsapp/state');
const stateDir = makeTmpDir('p32-store-state-');
state.BASE_DIR = stateDir;
state.WEBHOOKS_FILE = path.join(stateDir, 'webhooks.json');
state.SESSION_SETTINGS_FILE = path.join(stateDir, 'session_settings.json');

const storeIndex = require('../src/whatsapp/storeIndex');
const storeModule = require('../src/whatsapp/store');

const TEST_SESSION = '__p32_store_perf__';
const JID = '5511999999999@s.whatsapp.net';

function makeMsg(id, text = 'oi') {
    return { key: { id, remoteJid: JID, fromMe: false }, message: { conversation: text } };
}

function makeAuthDbMock(initialSnapshot) {
    const calls = { loadStoreSnapshot: 0, saveStoreSnapshot: 0, snapshots: [] };
    return {
        calls,
        loadStoreSnapshot() {
            calls.loadStoreSnapshot++;
            return initialSnapshot || { chats: {}, contacts: {}, messages: {} };
        },
        saveStoreSnapshot(store) {
            calls.saveStoreSnapshot++;
            calls.snapshots.push(store);
        }
    };
}

test.after(() => {
    for (const key of Object.keys(state.sessions)) delete state.sessions[key];
    for (const dir of tmpDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    }
});

test('pushMessageWithLimit: popular o índice e atualizar in-place por msgId', () => {
    const store = { messages: {}, messageIndex: new Map() };

    storeIndex.pushMessageWithLimit(store, makeMsg('a', 'primeiro'));
    storeIndex.pushMessageWithLimit(store, makeMsg('b', 'segundo'));

    assert.equal(store.messages[JID].length, 2);
    assert.equal(store.messageIndex.get(JID).get('a').message.conversation, 'primeiro');
    assert.equal(store.messageIndex.get(JID).get('b').message.conversation, 'segundo');

    // Mesmo id: atualiza in-place, sem duplicar e preservando a identidade.
    const before = store.messageIndex.get(JID).get('a');
    storeIndex.pushMessageWithLimit(store, makeMsg('a', 'atualizado'));
    assert.equal(store.messages[JID].length, 2);
    const after = store.messageIndex.get(JID).get('a');
    assert.equal(after, before, 'objeto da lista deve ser reutilizado');
    assert.equal(after.message.conversation, 'atualizado');
});

test('pushMessageWithLimit: trim mantém o índice sincronizado com o cap', () => {
    const store = { messages: {}, messageIndex: new Map() };
    const total = state.MAX_MESSAGES_PER_CHAT + 10;
    for (let i = 0; i < total; i++) {
        storeIndex.pushMessageWithLimit(store, makeMsg(`m${i}`));
    }

    assert.equal(store.messages[JID].length, state.MAX_MESSAGES_PER_CHAT);
    const chatIndex = store.messageIndex.get(JID);
    assert.equal(chatIndex.size, state.MAX_MESSAGES_PER_CHAT);

    // As 10 primeiras foram podadas: não devem estar no índice nem na lista.
    for (let i = 0; i < 10; i++) {
        assert.equal(chatIndex.has(`m${i}`), false, `m${i} não deveria estar no índice`);
        assert.equal(storeIndex.getMessageById(store, JID, `m${i}`), undefined);
    }
    // A última continua acessível via índice.
    assert.equal(
        storeIndex.getMessageById(store, JID, `m${total - 1}`).key.id,
        `m${total - 1}`
    );
});

test('getMessageById: busca O(1) com fallback à lista quando não há índice', () => {
    const msg = makeMsg('x');
    const withIndex = { messages: { [JID]: [msg] }, messageIndex: new Map([[JID, new Map([['x', msg]])]]) };
    assert.equal(storeIndex.getMessageById(withIndex, JID, 'x'), msg);
    assert.equal(storeIndex.getMessageById(withIndex, JID, 'inexistente'), undefined);

    // Sem índice (store legado/mockado): fallback para a busca na lista.
    const withoutIndex = { messages: { [JID]: [msg] } };
    assert.equal(storeIndex.getMessageById(withoutIndex, JID, 'x'), msg);

    // Entradas inválidas são toleradas.
    assert.equal(storeIndex.getMessageById(null, JID, 'x'), undefined);
    assert.equal(storeIndex.getMessageById(withoutIndex, JID, null), undefined);
});

test('createStore: reconstrói o índice a partir do snapshot carregado', () => {
    const initial = {
        chats: {},
        contacts: {},
        messages: { [JID]: [makeMsg('s1'), makeMsg('s2')] }
    };
    const authDb = makeAuthDbMock(initial);
    const store = storeModule.createStore(TEST_SESSION, authDb);

    assert.equal(store.messageIndex.get(JID).get('s1').key.id, 's1');
    assert.equal(store.messageIndex.get(JID).get('s2').key.id, 's2');
    assert.equal(storeModule.getMessageById(store, JID, 's2').key.id, 's2');
});

test('messages.update: atualiza via índice e reflete na lista do store', () => {
    const authDb = makeAuthDbMock();
    const store = storeModule.createStore(TEST_SESSION, authDb);
    const ev = new EventEmitter();
    store.bind(ev);

    ev.emit('messages.upsert', {
        type: 'notify',
        messages: [makeMsg('u1', 'texto')]
    });
    const listRef = store.messages[JID];
    assert.ok(listRef && listRef.length === 1);

    ev.emit('messages.update', [
        { key: { id: 'u1', remoteJid: JID }, update: { status: 4 } }
    ]);

    // O update foi aplicado tanto no objeto indexado quanto na lista.
    assert.equal(store.messageIndex.get(JID).get('u1').status, 4);
    assert.equal(store.messages[JID][0].status, 4);
    assert.equal(store.messages[JID][0], store.messageIndex.get(JID).get('u1'));
});

test('dirty: scheduleStoreSave só persiste quando há mudanças', async () => {
    const authDb = makeAuthDbMock();
    const store = storeModule.createStore(TEST_SESSION, authDb);

    assert.equal(store.isDirty(), false);
    assert.equal(authDb.calls.saveStoreSnapshot, 0);

    // Sem mudanças: flushSave não deve escrever.
    store.flushSave();
    assert.equal(authDb.calls.saveStoreSnapshot, 0);

    // Com mudança: marca dirty, mas ainda não escreveu (debounce pendente).
    store.scheduleStoreSave();
    assert.equal(store.isDirty(), true);
    assert.equal(authDb.calls.saveStoreSnapshot, 0);

    // Agendamentos repetidos enquanto já sujo/pendente não disparam escritas.
    store.scheduleStoreSave();
    store.scheduleStoreSave();
    assert.equal(authDb.calls.saveStoreSnapshot, 0);

    // flushSave força a persistência e limpa o dirty.
    store.flushSave();
    assert.equal(store.isDirty(), false);
    assert.equal(authDb.calls.saveStoreSnapshot, 1);

    // Segundo flushSave sem mudanças não reescreve (evita reescrita desnecessária).
    store.flushSave();
    assert.equal(authDb.calls.saveStoreSnapshot, 1);
});

test('dirty: agendamentos repetidos coalescem em uma única escrita', () => {
    const authDb = makeAuthDbMock();
    const store = storeModule.createStore(TEST_SESSION, authDb);

    store.scheduleStoreSave();
    store.scheduleStoreSave();
    store.scheduleStoreSave();

    // O timer de debounce ainda está pendente; nada foi escrito ainda.
    assert.equal(authDb.calls.saveStoreSnapshot, 0);

    // flushSave consolida todas as mudanças pendentes numa única gravação.
    store.flushSave();
    assert.equal(authDb.calls.saveStoreSnapshot, 1);
    assert.equal(store.isDirty(), false);
});
