'use strict';

/**
 * Testes temáticos da Fase 5 — leitura-deterministica.
 *
 * Isolamento TOTAL: `better-sqlite3` é interceptado (require.cache) para abrir
 * `:memory:` antes de carregar qualquer módulo de `src/`; diretórios de estado
 * vão para `os.tmpdir()`. Nenhum acesso ao `global_directory.db` real e nenhuma
 * conexão Baileys real (sockets mockados em `state.sessions`).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// ---------------------------------------------------------------------
// 1. Isolamento (antes de qualquer require de src/).
// ---------------------------------------------------------------------
const BetterSqlite3 = require('better-sqlite3');
const sqliteEntry = require.resolve('better-sqlite3');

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
process.env.UPLOADS_DIR = makeTmpDir('f5-uploads-');

const state = require('../../src/whatsapp/state');
const stateDir = makeTmpDir('f5-state-');
state.BASE_DIR = stateDir;
state.WEBHOOKS_FILE = path.join(stateDir, 'webhooks.json');
state.SESSION_SETTINGS_FILE = path.join(stateDir, 'session_settings.json');

const express = require('express');
const routes = require('../../src/routes');
const evolutionRoutes = require('../../src/evolutionRoutes');
const { sessions } = state;

const globalDirectory = require('../../src/globalDirectory');
const identities = require('../../src/whatsapp/identities');
const { buildContactResolver } = require('../../src/whatsapp/contactsBatch');
const contactIdentity = require('../../src/services/contacts');
const { invalidatePushNameCache } = require('../../src/whatsapp/contactsIndexCache');
const { resolveDisplayName } = require('../../src/directoryDisplayName');

const SESSION_A = 'f5_session_a';
const SESSION_B = 'f5_session_b';
const PHONE = '5561999998888';
const JID = `${PHONE}@s.whatsapp.net`;

let server;
let baseUrl;

function makeSock() {
    return {
        user: { id: '5511000000000:1@s.whatsapp.net', name: 'Dono' },
        onWhatsApp: async (n) => [{ exists: true, jid: `${n}@s.whatsapp.net` }],
        profilePictureUrl: async () => null,
        fetchStatus: async () => null,
        groupMetadata: async () => ({ participants: [] })
    };
}

function makeStore() {
    return { contacts: {}, chats: {}, messages: {}, labels: {}, labelAssocs: {} };
}

test.before(async () => {
    for (const key of Object.keys(sessions)) delete sessions[key];
    sessions[SESSION_A] = { connectionStatus: 'connected', sock: makeSock(), store: makeStore() };
    sessions[SESSION_B] = { connectionStatus: 'connected', sock: makeSock(), store: makeStore() };

    const app = express();
    app.use(express.json());
    app.use('/api', routes);
    app.use(evolutionRoutes);
    app.use('/api', evolutionRoutes);

    server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
    if (server) await new Promise((resolve) => server.close(() => resolve()));
    for (const key of Object.keys(sessions)) delete sessions[key];
    globalDirectory.closeGlobalDirectory();
    for (const dir of tmpDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    }
});

const db = globalDirectory.db;

function resetDb() {
    for (const table of ['session_contacts', 'lid_pn_map', 'identities']) {
        db.prepare(`DELETE FROM ${table}`).run();
    }
    for (const sid of [SESSION_A, SESSION_B]) {
        // Store NOVA por teste: o índice de pushName é cacheado pela referência
        // da store (P3-2B); reutilizar o objeto herdaria nomes de outro teste.
        sessions[sid].store = makeStore();
    }
    invalidatePushNameCache();
}

test.beforeEach(() => resetDb());

async function getJson(urlPath) {
    const res = await fetch(`${baseUrl}${urlPath}`);
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch (_) { body = text; }
    return { status: res.status, body };
}

/** Semeia um contato completo: global + sessão A + sessão B. */
function seedIsolation(phone = PHONE) {
    globalDirectory.upsertIdentity({
        phone,
        pushName: 'Push Global',
        verifiedName: 'Empresa Verificada'
    });
    globalDirectory.upsertSessionContact(SESSION_A, phone, {
        addressbookName: 'Agenda Alpha', sourceType: 'manual'
    });
    globalDirectory.upsertSessionContact(SESSION_B, phone, {
        addressbookName: 'Agenda Beta', sourceType: 'manual'
    });
}

// ---------------------------------------------------------------------
// 1. Helper único: ordem de prioridade completa.
// ---------------------------------------------------------------------
test('F5 helper: ordem manual > agenda > crm > verified > notify > push > null', () => {
    const full = {
        sessionContact: { name: 'Manual Sessao', notify: 'Notify Sessao' },
        sessionDir: { addressbook_name: 'Agenda Sessao', crm_name: 'CRM Sessao' },
        globalDir: { verified_name: 'Verificado', push_name: 'Push Global' }
    };
    assert.equal(resolveDisplayName(full), 'Manual Sessao');

    assert.equal(resolveDisplayName({
        sessionContact: { notify: 'Notify Sessao' },
        sessionDir: { addressbook_name: 'Agenda Sessao', crm_name: 'CRM Sessao' },
        globalDir: full.globalDir
    }), 'Agenda Sessao');

    assert.equal(resolveDisplayName({
        sessionContact: { notify: 'Notify Sessao' },
        sessionDir: { addressbook_name: null, crm_name: 'CRM Sessao' },
        globalDir: full.globalDir
    }), 'CRM Sessao');

    assert.equal(resolveDisplayName({
        sessionContact: { notify: 'Notify Sessao' },
        sessionDir: null,
        globalDir: full.globalDir
    }), 'Verificado');

    assert.equal(resolveDisplayName({
        sessionContact: { notify: 'Notify Sessao' },
        sessionDir: null,
        globalDir: { push_name: 'Push Global' }
    }), 'Notify Sessao');

    assert.equal(resolveDisplayName({
        sessionContact: null,
        sessionDir: null,
        globalDir: { push_name: 'Push Global' }
    }), 'Push Global');

    assert.equal(resolveDisplayName({}), null);
    assert.equal(resolveDisplayName(), null);
    // Helper oficial de `whatsapp/identities` é a MESMA regra.
    assert.equal(identities.resolveDisplayName(full), resolveDisplayName(full));
});

// ---------------------------------------------------------------------
// 2. Consistência entre /profile, /group-members e /resolve.
// ---------------------------------------------------------------------
test('F5 consistência: /profile, /group-members e /resolve usam a mesma prioridade', async () => {
    seedIsolation();
    // Contato em memória com apenas `notify` (posição após nomes da sessão).
    sessions[SESSION_A].store.contacts[JID] = { id: JID, notify: 'Notificação Store' };

    // Nome manual do store precede agenda (ordem única); `notify` fica depois.
    sessions[SESSION_A].store.contacts[JID].name = 'Nome Manual Store';
    // (contactIdentity testado diretamente abaixo; carregamento do service pode
    // ser isolado do Express, então a ordem é validada via helper + /resolve.)
    const direct = contactIdentity.resolveContactIdentity(
        { globalDirectory },
        sessions[SESSION_A].store,
        { jid: JID },
        PHONE,
        { sessionId: SESSION_A }
    );
    assert.equal(direct.name, 'Nome Manual Store');
    delete sessions[SESSION_A].store.contacts[JID].name;

    const profile = await getJson(`/api/${SESSION_A}/profile/${PHONE}`);
    assert.equal(profile.status, 200);
    assert.equal(profile.body.exists, true);
    assert.equal(profile.body.name, 'Agenda Alpha');

    const resolve = await getJson(`/api/directory/resolve/${PHONE}?sessionId=${SESSION_A}`);
    assert.equal(resolve.status, 200);
    assert.equal(resolve.body.success, true);
    assert.equal(resolve.body.identity.name, 'Agenda Alpha');

    sessions[SESSION_A].sock.groupMetadata = async () => ({
        participants: [{ id: JID, admin: null }]
    });
    const members = await getJson(`/api/${SESSION_A}/groups/120363000000000000@g.us/participants`);
    assert.equal(members.status, 200);
    assert.equal(members.body.success, true);
    assert.equal(members.body.participants.length, 1);
    assert.equal(members.body.participants[0].name, 'Agenda Alpha');

    // Mesma sessão, sem registro privado: verified_name global (mesmo em /resolve).
    const otherPhone = '5561977776666';
    globalDirectory.upsertIdentity({ phone: otherPhone, verifiedName: 'Global Verificada' });
    sessions[SESSION_A].store.contacts[`${otherPhone}@s.whatsapp.net`] = {
        id: `${otherPhone}@s.whatsapp.net`,
        notify: 'Notify Terceiro'
    };
    const profile2 = await getJson(`/api/${SESSION_A}/profile/${otherPhone}`);
    assert.equal(profile2.body.name, 'Global Verificada');
    const resolve2 = await getJson(`/api/directory/resolve/${otherPhone}?sessionId=${SESSION_A}`);
    assert.equal(resolve2.body.identity.name, 'Global Verificada');
});

test('F5 consistência: CRM da sessão vence verified global, notify fica depois', async () => {
    globalDirectory.upsertIdentity({ phone: PHONE, pushName: 'Push Global', verifiedName: 'Verificado' });
    globalDirectory.upsertSessionContact(SESSION_A, PHONE, { crmName: 'Cliente CRM', sourceType: 'crm' });
    sessions[SESSION_A].store.contacts[JID] = { id: JID, notify: 'Notificação Store' };

    const identity = contactIdentity.resolveContactIdentity(
        { globalDirectory },
        sessions[SESSION_A].store,
        { jid: JID },
        PHONE,
        { sessionId: SESSION_A }
    );
    assert.equal(identity.name, 'Cliente CRM');
    const resolve = await getJson(`/api/directory/resolve/${PHONE}?sessionId=${SESSION_A}`);
    assert.equal(resolve.body.identity.name, 'Cliente CRM');
});

test('F5 consistência: sem nome privado o resolve cai em verified/push global', async () => {
    globalDirectory.upsertIdentity({ phone: PHONE, pushName: 'Push Global' });
    let resolve = await getJson(`/api/directory/resolve/${PHONE}?sessionId=${SESSION_A}`);
    assert.equal(resolve.body.identity.name, 'Push Global');

    globalDirectory.upsertIdentity({ phone: PHONE, verifiedName: 'Verificado Global' });
    resolve = await getJson(`/api/directory/resolve/${PHONE}?sessionId=${SESSION_A}`);
    assert.equal(resolve.body.identity.name, 'Verificado Global');
    // Sem `sessionId` o contrato permanece o global.
    resolve = await getJson(`/api/directory/resolve/${PHONE}`);
    assert.equal(resolve.body.identity.name, 'Verificado Global');
});

// ---------------------------------------------------------------------
// 3. Isolamento entre sessão A e sessão B no mesmo número.
// ---------------------------------------------------------------------
test('F5 isolamento: sessão B nunca lê o nome privado da sessão A', async () => {
    seedIsolation();
    // Remove o nome privado de B para expor qualquer vazamento.
    db.prepare(`DELETE FROM session_contacts WHERE session_id = ?`).run(SESSION_B);

    const profileB = await getJson(`/api/${SESSION_B}/profile/${PHONE}`);
    assert.equal(profileB.body.name, 'Empresa Verificada', 'B vê o global, nunca o nome de A');

    const resolveA = await getJson(`/api/directory/resolve/${PHONE}?sessionId=${SESSION_A}`);
    assert.equal(resolveA.body.identity.name, 'Agenda Alpha');
    const resolveB = await getJson(`/api/directory/resolve/${PHONE}?sessionId=${SESSION_B}`);
    assert.equal(resolveB.body.identity.name, 'Empresa Verificada');

    // Leitura em lote também é escopada por sessão.
    const batchA = globalDirectory.getIdentitiesByPhones([PHONE], { sessionId: SESSION_A });
    assert.equal(batchA.get(PHONE).name, 'Agenda Alpha');
    assert.equal(batchA.get(PHONE).crmName, null);
    const batchB = globalDirectory.getIdentitiesByPhones([PHONE], { sessionId: SESSION_B });
    assert.equal(batchB.get(PHONE).name, 'Empresa Verificada');
    // Sem sessão: visão global pura (sem nomes privados de nenhuma sessão).
    const batchNone = globalDirectory.getIdentitiesByPhones([PHONE]);
    assert.equal(batchNone.get(PHONE).name, 'Empresa Verificada');
});

test('F5 isolamento: nome privado de B não vaza para A (e vice-versa)', async () => {
    seedIsolation();
    db.prepare(`DELETE FROM session_contacts WHERE session_id = ?`).run(SESSION_A);
    // `manual` já gravado por B no seed vence o novo write (hierarquia E3).
    sessions[SESSION_B].store.contacts[JID] = { id: JID, notify: 'Notificação Beta' };

    const profileA = await getJson(`/api/${SESSION_A}/profile/${PHONE}`);
    assert.equal(profileA.body.name, 'Empresa Verificada');
    const profileB = await getJson(`/api/${SESSION_B}/profile/${PHONE}`);
    assert.equal(profileB.body.name, 'Agenda Beta');
    assert.equal(globalDirectory.getSessionContact(SESSION_B, PHONE).source_type, 'manual');

    const resolverA = buildContactResolver([JID], { sessionId: SESSION_A });
    assert.equal(resolverA.getContactInfo(JID).name, 'Empresa Verificada', 'A não herda o nome de B');
    const resolverB = buildContactResolver([JID], { sessionId: SESSION_B });
    assert.equal(resolverB.getContactInfo(JID).name, 'Agenda Beta');
});

test('F5 cache: escritura de nome privado aparece na próxima leitura da sessão', () => {
    globalDirectory.upsertIdentity({ phone: PHONE, pushName: 'Push Global' });
    globalDirectory.recordLidMapping('196199999888@lid', PHONE);
    let resolver = buildContactResolver([JID, '196199999888@lid'], { sessionId: SESSION_A });
    assert.equal(resolver.getContactInfo(JID).name, 'Push Global');

    globalDirectory.upsertSessionContact(SESSION_A, PHONE, { addressbookName: 'Nome Novo', sourceType: 'manual' });
    resolver = buildContactResolver([JID, '196199999888@lid'], { sessionId: SESSION_A });
    assert.equal(resolver.getContactInfo(JID).name, 'Nome Novo');
    // Registro por LID resolve o mesmo telefone e o mesmo nome privado.
    assert.equal(resolver.getIdentity('196199999888@lid').name, 'Nome Novo');
});

// ---------------------------------------------------------------------
// 4. TTL: registro expirado ignorado imediatamente (antes do cron).
// ---------------------------------------------------------------------
test('F5 TTL: registro expirado some do /profile, /resolve e do lote sem cron', async () => {
    globalDirectory.upsertIdentity({ phone: PHONE, pushName: 'Push Global', verifiedName: 'Empresa Verificada' });
    sessions[SESSION_A].store.contacts[JID] = { id: JID, notify: 'Notificação Store' };
    globalDirectory.upsertSessionContact(SESSION_A, PHONE, {
        addressbookName: 'Agenda Expirada',
        sourceType: 'agenda'
    });
    globalDirectory.upsertSessionContact(SESSION_A, PHONE, {
        addressbookName: 'Manual Valido',
        sourceType: 'manual'
    });

    let resolve = await getJson(`/api/directory/resolve/${PHONE}?sessionId=${SESSION_A}`);
    assert.equal(resolve.body.identity.name, 'Manual Valido');

    // Expira todas as linhas de A no banco (cron ainda não rodou).
    db.prepare(`UPDATE session_contacts SET expires_at = ? WHERE session_id = ?`)
        .run(Date.now() - 1000, SESSION_A);

    assert.equal(globalDirectory.getSessionContact(SESSION_A, PHONE), null, 'getSessionContact filtra TTL no SQL');
    resolve = await getJson(`/api/directory/resolve/${PHONE}?sessionId=${SESSION_A}`);
    assert.equal(resolve.body.identity.name, 'Empresa Verificada', 'expirado não é servido (cai no global)');
    assert.equal(resolve.body.identity.addressbookName, null);

    const profile = await getJson(`/api/${SESSION_A}/profile/${PHONE}`);
    // Nome obrigatório: sem registro ativo, cai no fato global (verified).
    assert.equal(profile.body.name, 'Empresa Verificada');

    const batch = globalDirectory.getIdentitiesByPhones([PHONE], { sessionId: SESSION_A });
    assert.equal(batch.get(PHONE).name, 'Empresa Verificada', 'expirado não é servido');
    assert.equal(batch.get(PHONE).pushName, 'Push Global');
    assert.equal(batch.get(PHONE).addressbookName, null);
    // Linhas continuam no banco (o cron é quem remove).
    assert.equal(db.prepare(`SELECT COUNT(*) AS cnt FROM session_contacts`).get().cnt, 1);
});

test('F5 TTL: vencido hoje (expires_at = agora) já não é servido', async () => {
    globalDirectory.upsertIdentity({ phone: PHONE });
    db.prepare(
        `INSERT INTO session_contacts (session_id, phone_e164, addressbook_name, source_type, updated_at, expires_at)
         VALUES (?, ?, 'Vencido Agora', 'manual', ?, ?)`
    ).run(SESSION_A, PHONE, Date.now(), Date.now());
    assert.equal(globalDirectory.getSessionContact(SESSION_A, PHONE), null);
    const resolve = await getJson(`/api/directory/resolve/${PHONE}?sessionId=${SESSION_A}`);
    assert.equal(resolve.body.identity.name, null);
});

// ---------------------------------------------------------------------
// 5. Contrato de /api/directory/stats (campos legados + novas métricas).
// ---------------------------------------------------------------------
test('F5 stats: contrato preserva legados e expõe identities/sessionContacts/lidPnMap', async () => {
    globalDirectory.upsertIdentity({ phone: PHONE, pushName: 'Push Global' });
    globalDirectory.upsertIdentity({ phone: '5511988887777' });
    globalDirectory.upsertIdentity({ phone: '5511977776666' });
    globalDirectory.upsertSessionContact(SESSION_A, PHONE, { addressbookName: 'Ativo', sourceType: 'manual' });
    // Legado gravado direto na tabela (expirado) para não ser promovido a manual.
    db.prepare(
        `INSERT INTO session_contacts (session_id, phone_e164, addressbook_name, source_type, updated_at, expires_at)
         VALUES (?, ?, 'Expirado', 'manual', ?, ?)`
    ).run(SESSION_B, '5511988887777', Date.now(), Date.now() - 1000);
    db.prepare(
        `INSERT INTO session_contacts (session_id, phone_e164, crm_name, source_type, updated_at, expires_at)
         VALUES (?, ?, 'CRM B', 'crm', ?, NULL)`
    ).run(SESSION_B, '5511977776666', Date.now());
    db.prepare(`UPDATE session_contacts SET expires_at = ? WHERE session_id = ? AND phone_e164 = ?`)
        .run(Date.now() - 1000, SESSION_B, '5511988887777');
    globalDirectory.recordLidMapping('196199999888@lid', PHONE);

    const stats = globalDirectory.getStats();
    for (const legacy of ['totalIdentities', 'totalLidMappings', 'totalCrmNamed', 'totalPushNamed', 'totalAddressbookNamed']) {
        assert.equal(typeof stats[legacy], 'number', `campo legado ${legacy}`);
    }
    assert.equal(stats.totalIdentities, 3);
    assert.equal(stats.totalLidMappings, 1);
    assert.equal(stats.totalPushNamed, 1);
    assert.equal(stats.totalAddressbookNamed, 1, 'só nomes de agenda ativos (vencido não conta)');
    assert.equal(stats.totalCrmNamed, 1);

    assert.deepEqual(stats.identities, { total: 3 });
    assert.deepEqual(stats.sessionContacts, { total: 3, active: 2, expired: 1 });
    assert.deepEqual(stats.lidPnMap, { total: 1 });

    const res = await getJson('/api/directory/stats');
    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.deepEqual(Object.keys(res.body.stats).sort(), [
        'identities', 'lidPnMap', 'sessionContacts', 'totalAddressbookNamed',
        'totalCrmNamed', 'totalIdentities', 'totalLidMappings', 'totalPushNamed'
    ]);
    assert.equal(typeof res.body.stats.sessionContacts.active, 'number');
    assert.equal(typeof res.body.stats.sessionContacts.expired, 'number');
    assert.equal(res.body.stats.expired, undefined);
});

test('F5 stats: banco vazio responde zeros sem erro', async () => {
    const stats = globalDirectory.getStats();
    assert.deepEqual(stats.sessionContacts, { total: 0, active: 0, expired: 0 });
    assert.deepEqual(stats.lidPnMap, { total: 0 });
    assert.equal(stats.totalIdentities, 0);
});
