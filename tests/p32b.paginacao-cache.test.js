'use strict';

/**
 * Testes da fase P3-2B (paginação opcional + cache curto de pushName).
 *
 * Isolamento TOTAL:
 * - `better-sqlite3` interceptado para banco em memória ANTES de qualquer
 *   require de `src/` (nunca toca em arquivos `.db*` reais).
 * - `BASE_DIR`/webhooks/settings vão para `os.tmpdir()`, removidos no `after`.
 * - Sessões são mocks em memória; nenhuma conexão real ao WhatsApp.
 *
 * Cobre: `limit`/`offset` em chats/contatos/grupos (nativo e Evolution) com
 * retrocompatibilidade (sem paginação → lista inteira) e a invalidação do cache
 * `jid -> pushName` por `contacts.upsert`.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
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
const stateDir = makeTmpDir('p32b-state-');
state.BASE_DIR = stateDir;
state.WEBHOOKS_FILE = path.join(stateDir, 'webhooks.json');
state.SESSION_SETTINGS_FILE = path.join(stateDir, 'session_settings.json');

const express = require('express');
const routes = require('../src/routes');
const evolutionRoutes = require('../src/evolutionRoutes');
const whatsapp = require('../src/whatsapp');
const contactsBatch = require('../src/whatsapp/contactsBatch');
const contactsIndexCache = require('../src/whatsapp/contactsIndexCache');

const SESSION = 'p32b';
const EVO = 'p32bevo';

// ---------------------------------------------------------------------
// 2. Fixtures e servidor HTTP.
// ---------------------------------------------------------------------
function phoneJid(n) {
    return `55119${String(n).padStart(8, '0')}@s.whatsapp.net`;
}

function makeStore() {
    const contacts = {};
    const chats = {};
    for (let i = 0; i < 6; i++) {
        const jid = phoneJid(i);
        contacts[jid] = { id: jid, name: `Contato ${i}` };
        chats[jid] = { id: jid, name: `Chat ${i}`, conversationTimestamp: i };
    }
    return { contacts, chats, messages: {}, labels: {} };
}

function makeSock(groupCount = 5) {
    const participating = {};
    for (let i = 0; i < groupCount; i++) {
        const id = `12036300000000000${i}@g.us`;
        participating[id] = { id, subject: `Grupo ${i}`, participants: [] };
    }
    return {
        user: { id: `${phoneJid(0).split('@')[0]}:1@s.whatsapp.net` },
        onWhatsApp: async (n) => [{ exists: true, jid: `${n}@s.whatsapp.net` }],
        groupFetchAllParticipating: async () => participating
    };
}

let server;
let baseUrl;
let mockStore;

test.before(async () => {
    for (const key of Object.keys(state.sessions)) delete state.sessions[key];
    mockStore = makeStore();
    state.sessions[SESSION] = { connectionStatus: 'connected', sock: makeSock(), store: mockStore };
    state.sessions[EVO] = { connectionStatus: 'connected', sock: makeSock(), store: mockStore };

    whatsapp.getStore = () => mockStore;

    const app = express();
    app.use(express.json());
    app.use('/api', routes);
    app.use(evolutionRoutes);
    app.use('/api', evolutionRoutes);

    await new Promise((resolve) => {
        server = app.listen(0, '127.0.0.1', resolve);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
    if (server) await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    for (const key of Object.keys(state.sessions)) delete state.sessions[key];
    for (const dir of tmpDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    }
});

test.beforeEach(() => {
    contactsIndexCache.invalidatePushNameCache();
});

async function getJson(pathname) {
    const res = await fetch(`${baseUrl}${pathname}`);
    let json = null;
    try { json = await res.json(); } catch (_) {}
    return { res, json };
}

async function postJson(pathname, body) {
    const res = await fetch(`${baseUrl}${pathname}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
    });
    let json = null;
    try { json = await res.json(); } catch (_) {}
    return { res, json };
}

// ---------------------------------------------------------------------
// 3. Helpers puros (contactsIndexCache).
// ---------------------------------------------------------------------
test('paginate: sem limit mantém a lista inteira (retrocompatível)', () => {
    const items = [1, 2, 3, 4, 5];
    assert.equal(contactsBatch.paginate(items, {}), items);
    assert.equal(contactsBatch.paginate(items, { limit: 'abc' }), items);
    assert.equal(contactsBatch.paginate(items, { limit: 0 }), items);
    assert.deepEqual(contactsBatch.paginate(items, { limit: 2 }), [1, 2]);
    assert.deepEqual(contactsBatch.paginate(items, { limit: 2, offset: 2 }), [3, 4]);
    assert.deepEqual(contactsBatch.paginate(items, { limit: 10, offset: 100 }), []);
    assert.deepEqual(contactsBatch.paginate(null, { limit: 2 }), []);
});

test('parseNonNegativeInt: lê inteiros de query e ignora inválidos', () => {
    assert.equal(contactsBatch.parseNonNegativeInt('5'), 5);
    assert.equal(contactsBatch.parseNonNegativeInt(5), 5);
    assert.equal(contactsBatch.parseNonNegativeInt('-1'), null);
    assert.equal(contactsBatch.parseNonNegativeInt('x'), null);
    assert.equal(contactsBatch.parseNonNegativeInt(''), null);
    assert.equal(contactsBatch.parseNonNegativeInt(undefined), null);
});

// ---------------------------------------------------------------------
// 4. Paginação nas rotas nativas.
// ---------------------------------------------------------------------
test('GET /chats: limit/offset opcionais e lista completa sem parâmetros', async () => {
    const all = await getJson(`/api/${SESSION}/chats`);
    assert.equal(all.res.status, 200);
    assert.equal(all.json.chats.length, 6);

    const page = await getJson(`/api/${SESSION}/chats?limit=2&offset=2`);
    assert.equal(page.res.status, 200);
    assert.equal(page.json.chats.length, 2);
    assert.equal(page.json.chats[0].id, phoneJid(2));

    const beyond = await getJson(`/api/${SESSION}/chats?limit=2&offset=100`);
    assert.equal(beyond.json.chats.length, 0);
});

test('GET /contacts: limit/offset opcionais e count preservado', async () => {
    const all = await getJson(`/api/${SESSION}/contacts`);
    assert.equal(all.res.status, 200);
    assert.equal(all.json.contacts.length, 6);
    assert.equal(all.json.count, 6);

    const page = await getJson(`/api/${SESSION}/contacts?limit=3&offset=1`);
    assert.equal(page.json.contacts.length, 3);
    assert.equal(page.json.count, 6, 'count reflete o total, não a página');
});

test('GET /groups: limit/offset opcionais', async () => {
    const all = await getJson(`/api/${SESSION}/groups`);
    assert.equal(all.res.status, 200);
    assert.equal(all.json.groups.length, 5);

    const page = await getJson(`/api/${SESSION}/groups?limit=2&offset=3`);
    assert.equal(page.json.groups.length, 2);
    assert.equal(page.json.groups[0].id, '120363000000000003@g.us');
});

// ---------------------------------------------------------------------
// 5. Paginação nas rotas Evolution.
// ---------------------------------------------------------------------
test('POST /chat/findChats: limit/offset no body e na query', async () => {
    const all = await postJson(`/chat/findChats/${EVO}`, {});
    assert.equal(all.res.status, 200);
    assert.equal(all.json.length, 6);

    const byBody = await postJson(`/chat/findChats/${EVO}`, { limit: 2, offset: 4 });
    assert.equal(byBody.json.length, 2);
    assert.equal(byBody.json[0].remoteJid, phoneJid(4));

    const byQuery = await postJson(`/chat/findChats/${EVO}?limit=1&offset=0`, {});
    assert.equal(byQuery.json.length, 1);
});

test('POST /chat/findContacts: limit/offset opcionais', async () => {
    const all = await postJson(`/chat/findContacts/${EVO}`, {});
    assert.equal(all.res.status, 200);
    assert.equal(all.json.length, 6);

    const page = await postJson(`/chat/findContacts/${EVO}`, { limit: 2, offset: 2 });
    assert.equal(page.json.length, 2);
});

test('GET /group/fetchAllGroups: limit/offset opcionais (antes dos participantes)', async () => {
    const all = await getJson(`/group/fetchAllGroups/${EVO}`);
    assert.equal(all.res.status, 200);
    assert.equal(all.json.length, 5);

    const page = await getJson(`/group/fetchAllGroups/${EVO}?getParticipants=true&limit=2&offset=0`);
    assert.equal(page.json.length, 2);
    assert.deepEqual(page.json[0].participants, []);
});

// ---------------------------------------------------------------------
// 6. Cache `jid -> pushName` por sessão + invalidação.
// ---------------------------------------------------------------------
test('buildSessionContactIndex: reusa o índice em cache e reconstrói se a store muda', () => {
    const store = {
        contacts: { [phoneJid(0)]: { id: phoneJid(0), notify: 'Antigo' } },
        messages: {}
    };
    contactsIndexCache.invalidatePushNameCache();

    const first = contactsIndexCache.buildSessionContactIndex('cache-a', store);
    assert.equal(first.get(phoneJid(0)).pushName, 'Antigo');

    // Mesma store: devolve o MESMO índice (cache).
    const second = contactsIndexCache.buildSessionContactIndex('cache-a', store);
    assert.equal(second, first);

    // Outra store (referência) para a mesma sessão: reconstrói.
    const otherStore = {
        contacts: { [phoneJid(0)]: { id: phoneJid(0), notify: 'Novo' } },
        messages: {}
    };
    const third = contactsIndexCache.buildSessionContactIndex('cache-a', otherStore);
    assert.notEqual(third, first);
    assert.equal(third.get(phoneJid(0)).pushName, 'Novo');
});

test('onContactsUpsert invalida o cache: próxima leitura reflete o contato novo', () => {
    const jid = phoneJid(1);
    const store = { contacts: {}, messages: {} };
    contactsIndexCache.invalidatePushNameCache();

    // Popula o cache vazio.
    const before = contactsIndexCache.buildSessionContactIndex('cache-b', store);
    assert.equal(before.get(jid), undefined);

    // Novo contato chega (simulando o merge do store antes do evento).
    store.contacts[jid] = { id: jid, notify: 'Fulano' };
    // Sem invalidar, o índice em cache não vê a mudança.
    assert.equal(contactsIndexCache.buildSessionContactIndex('cache-b', store).get(jid), undefined);

    // Invalidação disparada pelo evento contacts.upsert.
    contactsIndexCache.onContactsUpsert();

    const after = contactsIndexCache.buildSessionContactIndex('cache-b', store);
    assert.equal(after.get(jid).pushName, 'Fulano');
});

test('buildContactResolver usa cache de sessão mas mantém fallback entre sessões', () => {
    const jid = phoneJid(2);
    const storeA = { contacts: {}, messages: { [jid]: [{ key: { remoteJid: jid, fromMe: false }, pushName: 'Da Sessão' }] } };
    const storeB = { contacts: { [jid]: { id: jid, notify: 'De Outra Sessão' } }, messages: {} };

    contactsIndexCache.invalidatePushNameCache();
    state.sessions['cache-session-a'] = { connectionStatus: 'connected', sock: {}, store: storeA };
    state.sessions['cache-session-b'] = { connectionStatus: 'connected', sock: {}, store: storeB };

    try {
        const resolver = contactsBatch.buildContactResolver([jid], {
            sessionId: 'cache-session-a',
            store: storeA
        });
        // pushName da própria sessão vence.
        assert.equal(resolver.getPushName(jid), 'Da Sessão');
    } finally {
        delete state.sessions['cache-session-a'];
        delete state.sessions['cache-session-b'];
        contactsIndexCache.invalidatePushNameCache();
    }
});
