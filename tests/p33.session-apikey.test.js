'use strict';

/**
 * Testes da fase P3-3C: API key opcional por sessão (`session_settings.json`).
 *
 * Contrato:
 * - `API_KEYS`/`API_KEY` permanece a chave ADMIN global (vale em qualquer rota);
 * - a `apiKey` de uma sessão vale ESTRITAMENTE para as rotas da própria
 *   `:sessionId`/`:instance`, comparada em tempo constante (`timingSafeEqual`);
 * - rotas administrativas (sem identificador) nunca aceitam chave de sessão.
 *
 * Isolamento: `better-sqlite3` em memória antes de qualquer require de `src/`;
 * `session_settings.json`/`webhooks.json`/`BASE_DIR` redirecionados para
 * `os.tmpdir()` ANTES de carregar a persistência (que captura os paths no load).
 * Nenhum `.db`, `session_settings.json` ou upload real é tocado.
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
process.env.UPLOADS_DIR = makeTmpDir('p33c-uploads-');

const state = require('../src/whatsapp/state');
const stateDir = makeTmpDir('p33c-state-');
state.BASE_DIR = stateDir;
state.WEBHOOKS_FILE = path.join(stateDir, 'webhooks.json');
state.SESSION_SETTINGS_FILE = path.join(stateDir, 'session_settings.json');

// Requeridos DEPOIS do redirecionamento: capturam o path em tmp no load.
const persistence = require('../src/whatsapp/persistence');
const apiKeyAuth = require('../src/apiKeyAuth');
const { createApp } = require('../src/app');
const { sessions } = state;

// ---------------------------------------------------------------------
// 2. Helpers de ambiente / HTTP.
// ---------------------------------------------------------------------
const ENV_KEYS = ['NODE_ENV', 'API_KEYS', 'API_KEY'];
const originalEnv = {};
for (const key of ENV_KEYS) originalEnv[key] = process.env[key];

function setEnv(values) {
    for (const [key, value] of Object.entries(values)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
}

const ADMIN_KEY = 'p33c-admin-key';

function resetState() {
    setEnv({ NODE_ENV: 'test', API_KEYS: ADMIN_KEY, API_KEY: undefined });
    for (const key of Object.keys(sessions)) delete sessions[key];
    try { fs.rmSync(state.SESSION_SETTINGS_FILE, { force: true }); } catch (_) {}
}

let server;
let baseUrl;

test.before(async () => {
    resetState();
    const app = createApp();
    await new Promise((resolve) => {
        server = app.listen(0, '127.0.0.1', resolve);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
    if (server) {
        await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
    for (const key of ENV_KEYS) {
        if (originalEnv[key] === undefined) delete process.env[key];
        else process.env[key] = originalEnv[key];
    }
    for (const dir of tmpDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    }
});

test.beforeEach(() => resetState());

// ---------------------------------------------------------------------
// 3. Persistência da apiKey por sessão.
// ---------------------------------------------------------------------
test('persistence: setSessionApiKey grava e getSessionApiKey lê; vazio remove', async () => {
    await persistence.setSessionApiKey('sessA', '  chave-da-sessao-A  ');
    assert.equal(persistence.getSessionApiKey('sessA'), 'chave-da-sessao-A');
    assert.equal(persistence.getSessionApiKey('sessB'), null);

    // Não sobrescreve outros settings da sessão (showOnline).
    await persistence.setOnlineStatus('sessA', true);
    assert.equal(persistence.getSessionApiKey('sessA'), 'chave-da-sessao-A');
    assert.equal(persistence.getSessionSettings().sessA.showOnline, true);

    await persistence.setSessionApiKey('sessA', '');
    assert.equal(persistence.getSessionApiKey('sessA'), null);
    assert.equal(persistence.getSessionSettings().sessA.showOnline, true);
});

// ---------------------------------------------------------------------
// 4. extractIdentifier: distingue rotas de sessão de rotas administrativas.
// ---------------------------------------------------------------------
test('extractIdentifier: rotas nativas/Evolution vs. administrativas', () => {
    const cases = [
        [{ path: '/api/minhaSessao/status' }, 'minhaSessao'],
        [{ path: '/minhaSessao/status' }, 'minhaSessao'],
        [{ path: '/message/sendText/minhaInstancia' }, 'minhaInstancia'],
        [{ path: '/api/message/sendText/minhaInstancia' }, 'minhaInstancia'],
        [{ path: '/instance/connectionState/minhaInstancia' }, 'minhaInstancia'],
        [{ path: '/api/instance/connectionState/minhaInstancia' }, 'minhaInstancia'],
        [{ path: '/api/sessions' }, null],
        [{ path: '/api/metrics' }, null],
        [{ path: '/api/directory/stats' }, null],
        [{ path: '/api/sse-token' }, null],
        [{ path: '/instance/create' }, null],
        [{ path: '/instance/fetchInstances' }, null]
    ];
    for (const [req, expected] of cases) {
        assert.equal(apiKeyAuth.extractIdentifier(req), expected, `path ${req.path}`);
    }
});

// ---------------------------------------------------------------------
// 5. Middleware: escopo estrito por sessão.
// ---------------------------------------------------------------------
test('apiKey de sessão autentica SOMENTE as rotas da própria sessão', async () => {
    await persistence.setSessionApiKey('sessA', 'k-sess-A');
    await persistence.setSessionApiKey('sessB', 'k-sess-B');

    const own = await fetch(`${baseUrl}/api/sessA/status`, { headers: { 'x-api-key': 'k-sess-A' } });
    assert.equal(own.status, 200, 'chave da própria sessão deve autenticar');

    const other = await fetch(`${baseUrl}/api/sessB/status`, { headers: { 'x-api-key': 'k-sess-A' } });
    assert.equal(other.status, 401, 'chave de sessão não pode acessar outra sessão');

    const wrong = await fetch(`${baseUrl}/api/sessA/status`, { headers: { 'x-api-key': 'k-sess-B' } });
    assert.equal(wrong.status, 401, 'chave de outra sessão é inválida');
});

test('apiKey de sessão funciona em rotas Evolution da própria :instance', async () => {
    await persistence.setSessionApiKey('instA', 'k-inst-A');

    const own = await fetch(`${baseUrl}/instance/connectionState/instA`, {
        headers: { 'x-api-key': 'k-inst-A' }
    });
    assert.notEqual(own.status, 401, 'chave da própria instância deve autenticar');

    const ownApi = await fetch(`${baseUrl}/api/instance/connectionState/instA`, {
        headers: { 'x-api-key': 'k-inst-A' }
    });
    assert.notEqual(ownApi.status, 401, 'prefixo /api também deve aceitar a chave da própria instância');

    const other = await fetch(`${baseUrl}/api/message/sendText/instB`, {
        method: 'POST',
        headers: { 'x-api-key': 'k-inst-A', 'content-type': 'application/json' },
        body: JSON.stringify({ number: '5511999999999', text: 'oi' })
    });
    assert.equal(other.status, 401, 'chave de instância não pode acessar outra instância');
});

test('chave de sessão NÃO acessa rotas administrativas (sem identificador)', async () => {
    await persistence.setSessionApiKey('sessA', 'k-sess-A');

    for (const url of ['/api/sessions', '/api/metrics', '/api/sse-token']) {
        const method = url === '/api/sse-token' ? 'POST' : 'GET';
        const res = await fetch(`${baseUrl}${url}`, {
            method,
            headers: { 'x-api-key': 'k-sess-A' }
        });
        assert.equal(res.status, 401, `${method} ${url} não deve aceitar chave de sessão`);
    }
});

test('chave ADMIN global continua valendo em qualquer rota', async () => {
    await persistence.setSessionApiKey('sessA', 'k-sess-A');

    const admin = await fetch(`${baseUrl}/api/sessB/status`, { headers: { 'x-api-key': ADMIN_KEY } });
    assert.equal(admin.status, 200);
    const adminList = await fetch(`${baseUrl}/api/sessions`, { headers: { 'x-api-key': ADMIN_KEY } });
    assert.equal(adminList.status, 200);
});

test('sem chave na rota segue exigindo autenticação (401 sem header)', async () => {
    await persistence.setSessionApiKey('sessA', 'k-sess-A');
    const res = await fetch(`${baseUrl}/api/sessA/status`);
    assert.equal(res.status, 401);
});

test('isValidSessionApiKey usa comparação por tamanho+timingSafeEqual', async () => {
    await persistence.setSessionApiKey('sessA', 'chave-certa');
    assert.equal(apiKeyAuth.isValidSessionApiKey('chave-certa', 'sessA'), true);
    assert.equal(apiKeyAuth.isValidSessionApiKey('chave-errada', 'sessA'), false);
    assert.equal(apiKeyAuth.isValidSessionApiKey('chave-certa', 'sessB'), false);
    assert.equal(apiKeyAuth.isValidSessionApiKey('', 'sessA'), false);
    assert.equal(apiKeyAuth.isValidSessionApiKey('chave-certa', null), false);
});
