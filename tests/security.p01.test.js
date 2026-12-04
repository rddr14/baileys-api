'use strict';

/**
 * Testes de segurança da fase P0-1.
 *
 * Garantias:
 * - Identificadores de sessão/instância inválidos são rejeitados (400 no HTTP,
 *   erro no helper/SQLite) antes de qualquer acesso ao filesystem.
 * - `GET /api/sessions` nunca expõe o `secret` do webhook (apenas `hasSecret`).
 *
 * Segurança de disco: `webhooks.json`, `session_settings.json`, `labels_*.json`,
 * `global_directory.db` e `uploads/` reais NUNCA são lidos, escritos ou apagados.
 * - `better-sqlite3` é interceptado para um banco em memória antes de carregar routers.
 * - Arquivos de configuração em JSON são redirecionados para um diretório temporário.
 * - Operações de sessão mockadas e caminhos de SQLite apontam para diretórios temporários.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const ROOT = path.join(__dirname, '..');

// ---------------------------------------------------------------------
// 1. Isolamento de disco (antes de qualquer require de src/).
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

// Webhooks/settings do domínio: usar sempre JSON vazio em diretório temporário.
const webhooksTmpFile = path.join(makeTmpDir('baileys-p01-hooks-'), 'webhooks.json');
const settingsTmpFile = path.join(makeTmpDir('baileys-p01-settings-'), 'session_settings.json');

const persistence = require('../src/whatsapp/persistence');
const realGetWebhooks = persistence.getWebhooks;
const realGetSessionSettings = persistence.getSessionSettings;

persistence.getWebhooks = function getWebhooksIsolated() {
    if (!fs.existsSync(webhooksTmpFile)) return {};
    try { return JSON.parse(fs.readFileSync(webhooksTmpFile, 'utf8')); } catch (_) { return {}; }
};
persistence.getSessionSettings = function getSessionSettingsIsolated() {
    if (!fs.existsSync(settingsTmpFile)) return {};
    try { return JSON.parse(fs.readFileSync(settingsTmpFile, 'utf8')); } catch (_) { return {}; }
};

test.after(() => {
    persistence.getWebhooks = realGetWebhooks;
    persistence.getSessionSettings = realGetSessionSettings;
    for (const dir of tmpDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    }
});

// ---------------------------------------------------------------------
// 2. Módulos carregados após o isolamento.
// ---------------------------------------------------------------------
const {
    SESSION_ID_REGEX,
    isValidSessionId,
    assertValidSessionId,
    resolveInsideBase
} = require('../src/utils/sessionId');
const sqliteAuthState = require('../src/sqliteAuthState');
const whatsapp = require('../src/whatsapp');
const { sessions } = require('../src/whatsapp/state');
const { createValidateSessionParam } = require('../src/http/middlewares');

const routes = require('../src/routes');
const evolutionRoutes = require('../src/evolutionRoutes');
const valueRoutes = require('../src/routes/valueRoutes');
const evolutionValueRoutes = require('../src/evolution/valueRoutes');

const MALICIOUS_IDS = ['../etc', '..\\win', 'foo/bar', '%2e%2e', '', 'a'.repeat(65), 'a b', '..', '.'];
const VALID_IDS = ['default', 'empresa_01-prod'];

// ---------------------------------------------------------------------
// 3. Helper + SQLite.
// ---------------------------------------------------------------------
test('SESSION_ID_REGEX é estrita', () => {
    assert.ok(SESSION_ID_REGEX instanceof RegExp);
    assert.equal(SESSION_ID_REGEX.source, '^[a-zA-Z0-9_-]{1,64}$');
});

test('isValidSessionId aceita somente ids válidos', () => {
    for (const id of VALID_IDS) assert.equal(isValidSessionId(id), true, `deveria aceitar ${id}`);
    for (const id of [...MALICIOUS_IDS, null, undefined, 42, {}, 'a'.repeat(64) + 'b']) {
        assert.equal(isValidSessionId(id), false, `deveria rejeitar ${String(id)}`);
    }
    assert.equal(isValidSessionId('a'.repeat(64)), true);
});

test('assertValidSessionId lança erro 400 explícito', () => {
    for (const id of MALICIOUS_IDS) {
        assert.throws(() => assertValidSessionId(id), (err) => err.code === 'INVALID_SESSION_ID' && err.status === 400);
    }
    for (const id of VALID_IDS) assert.equal(assertValidSessionId(id), id);
});

test('SQLite: ids maliciosos são rejeitados sem tocar em disco', () => {
    const base = makeTmpDir('baileys-p01-sqlite-');
    for (const id of MALICIOUS_IDS) {
        assert.throws(() => sqliteAuthState.deleteSQLiteSession(id, base), /inválido/);
        assert.throws(() => sqliteAuthState.resolveSessionDbPath(id, base), /inválido/);
    }
    assert.deepEqual(fs.readdirSync(base), []);
});

test('SQLite: ids válidos resolvem dentro do baseDir da sessão', () => {
    const base = makeTmpDir('baileys-p01-sqlite-ok-');
    for (const id of VALID_IDS) {
        const dbPath = sqliteAuthState.resolveSessionDbPath(id, base);
        assert.equal(path.dirname(dbPath), path.resolve(base));
        assert.equal(path.basename(dbPath), `auth_info_baileys_${id}.db`);
    }
});

test('resolveInsideBase: mantém dentro da base e bloqueia escape', () => {
    const base = makeTmpDir('baileys-p01-base-');
    const target = resolveInsideBase(base, 'labels_default.json');
    assert.ok(target.startsWith(base + path.sep));
    assert.throws(() => resolveInsideBase(base, '..', 'etc', 'passwd'), /escape/);
    assert.throws(() => resolveInsideBase(base, '/etc/passwd'), /escape/);
    assert.throws(() => resolveInsideBase(base), /própria base/);
});

test('persistence: labels com sessionId inválido não tocam no disco', () => {
    for (const id of MALICIOUS_IDS) {
        assert.deepEqual(persistence.getPersistedLabels(id), {});
        assert.throws(() => persistence.savePersistedLabels(id, { a: 1 }), /inválido/);
    }
    // Não deve existir `labels_*.json` criado fora do repo (sanity check do tmp).
    assert.equal(fs.existsSync(path.join(ROOT, 'labels_undefined.json')), false);
});

// ---------------------------------------------------------------------
// 4. Middleware de validação.
// ---------------------------------------------------------------------
test('createValidateSessionParam: 400 para ids inválidos e next() para válidos', () => {
    const mw = createValidateSessionParam({ paramName: 'sessionId', entityLabel: 'Sessão' });

    for (const id of MALICIOUS_IDS) {
        let statusCode = null;
        let payload = null;
        const res = {
            status(code) { statusCode = code; return this; },
            json(body) { payload = body; return this; }
        };
        let calledNext = false;
        mw({ params: { sessionId: id } }, res, () => { calledNext = true; });
        assert.equal(calledNext, false);
        assert.equal(statusCode, 400);
        assert.equal(typeof payload.error, 'string');
    }

    for (const id of VALID_IDS) {
        let calledNext = false;
        mw({ params: { sessionId: id } }, {}, () => { calledNext = true; });
        assert.equal(calledNext, true);
    }
});

// ---------------------------------------------------------------------
// 5. HTTP: rotas /api + raiz (server) + Evolution.
// ---------------------------------------------------------------------
let server;
let baseUrl;


// Mock de conexão: registra a sessão em memória sem abrir socket/SQLite real.
function openSession(sessionId, webhookUrl, secret) {
    if (webhookUrl) persistence.setWebhook(sessionId, webhookUrl, secret);
    sessions[sessionId] = { sock: { mocked: true }, connectionStatus: 'connected' };
}

// Sempre isola `webhooks.json`/`session_settings.json` no diretório temporário
// (pode ter sido sobrescrito por outro teste do mesmo processo).
function installIsolation() {
    persistence.getWebhooks = function getWebhooksIsolated() {
        if (!fs.existsSync(webhooksTmpFile)) return {};
        try { return JSON.parse(fs.readFileSync(webhooksTmpFile, 'utf8')); } catch (_) { return {}; }
    };
    persistence.getSessionSettings = function getSessionSettingsIsolated() {
        if (!fs.existsSync(settingsTmpFile)) return {};
        try { return JSON.parse(fs.readFileSync(settingsTmpFile, 'utf8')); } catch (_) { return {}; }
    };
}
installIsolation();

test.before(async () => {
    // Outros testes do mesmo processo podem ter deixado sessões em memória:
    // remove-as para isolar a asserção de `hasSecret`.
    for (const key of Object.keys(sessions)) delete sessions[key];
    installIsolation();
    openSession('default', 'https://example.test/hook/default', 'super-secret-value');
    openSession('empresa_01-prod', 'https://example.test/hook/outra');
    persistence.deleteWebhook('empresa_01-prod');

    const app = express();
    app.use(express.json());
    valueRoutes.registerValueRoutes(app);
    evolutionValueRoutes.registerEvolutionValueRoutes(app);
    app.use('/api', routes);
    app.use(evolutionRoutes);
    app.use('/api', evolutionRoutes);

    await new Promise((resolve) => {
        server = app.listen(0, '127.0.0.1', resolve);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
    if (server) {
        await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
});

async function getStatus(url) {
    const res = await fetch(url);
    return { res, body: await res.json().catch(() => null) };
}

test('GET /api/sessions não expõe secret e retorna hasSecret', async () => {
    // limpa sessões em memória herdadas de outros testes do mesmo processo
    for (const key of Object.keys(sessions)) {
        if (key !== 'default' && key !== 'empresa_01-prod') delete sessions[key];
    }

    const { res, body } = await getStatus(`${baseUrl}/api/sessions`);
    assert.equal(res.status, 200);
    assert.equal(body.success, true);

    const serialized = JSON.stringify(body);
    assert.equal(serialized.includes('super-secret-value'), false, 'secret vazou na listagem');

    const withSecret = body.sessions.find((s) => s.sessionId === 'default');
    // sessão sem webhook: ignora ids salvos no disco real (apenas leitura de nomes)
    const withoutSecret = body.sessions.find((s) => s.sessionId === 'empresa_01-prod');
    assert.ok(withSecret, 'sessão default deve aparecer');
    assert.ok(withoutSecret, 'sessão empresa_01-prod deve aparecer');

    assert.equal(withSecret.hasSecret, true);
    assert.equal(withSecret.webhookUrl, 'https://example.test/hook/default');
    assert.equal(Object.prototype.hasOwnProperty.call(withSecret, 'secret'), false);

    assert.equal(withoutSecret.hasSecret, false);
    assert.equal(withoutSecret.webhookUrl, null);
    assert.equal(JSON.stringify(withoutSecret).includes('example.test'), false);
});

for (const id of MALICIOUS_IDS) {
    if (id === '' || id === '.' || id === '..') continue; // não chegam ao router (normalização de URL)

    // `%2e%2e` puro é normalizado para `..` pelo roteador do Express 5 e cai em
    // 404 antes de qualquer handler; as demais formas (codificadas/compostas)
    // obrigatoriamente devem virar 400. Ambas as respostas são seguras.
    if (id === '%2e%2e') {
        test('GET /api/%2e%2e/status não atinge handler (400/404, nunca 200)', async () => {
            const { res } = await getStatus(`${baseUrl}/api/${encodeURIComponent(id)}/status`);
            assert.ok([400, 404].includes(res.status), `status inesperado: ${res.status}`);
        });
        continue;
    }

    const encoded = encodeURIComponent(id);
    const label = id;
    test(`GET /api/${label}/status → 400`, async () => {
        const { res, body } = await getStatus(`${baseUrl}/api/${encoded}/status`);
        assert.equal(res.status, 400);
        assert.equal(typeof body.error, 'string');
        assert.equal(JSON.stringify(body).includes('at '), false, 'payload não deve conter stacktrace');
    });
}

test('Rotas nativas com sessionId inválido em /api → 400', async () => {
    const targets = [
        ['DELETE', '/api/foo%2Fbar/session'],
        ['POST', '/api/%2e%2e%5Cwin/logout'],
        ['POST', '/api/..%5Cwin/start'],
        ['GET', '/api/..%2Fetc/status'],
        ['GET', '/api/a%20b/online-status']
    ];
    for (const [method, url] of targets) {
        const res = await fetch(`${baseUrl}${url}`, {
            method,
            headers: { 'content-type': 'application/json' },
            body: method === 'POST' ? JSON.stringify({ number: '1', message: 'x' }) : undefined
        });
        assert.equal(res.status, 400, `${method} ${url} deveria responder 400`);
    }
});

test('Rotas na raiz (server.js) com sessionId inválido → 400', async () => {
    const targets = [
        ['POST', '/foo%2Fbar/start'],
        ['GET', '/%2e%2e%5Cwin/status'],
        ['DELETE', '/..%5Cwin/session'],
        ['GET', '/..%2Fetc/qr']
    ];
    for (const [method, url] of targets) {
        const res = await fetch(`${baseUrl}${url}`, { method });
        assert.equal(res.status, 400, `${method} ${url} deveria responder 400`);
    }
});

test('Formas normalizadas pelo roteador (/../x, /./x) nunca chegam ao domínio', async () => {
    for (const url of ['/api/../etc/session', '/api/./status', '/api/../start']) {
        const res = await fetch(`${baseUrl}${url}`, { method: url.endsWith('session') ? 'DELETE' : 'POST' });
        assert.ok([400, 404].includes(res.status), `${url} respondeu ${res.status}`);
        const text = await res.text();
        assert.equal(text.includes('super-secret-value'), false);
    }
});

test('Evolution: instance inválido em params → 400', async () => {
    const targets = [
        ['GET', '/instance/connectionState/..%2Fetc'],
        ['DELETE', '/instance/delete/foo%2Fbar'],
        ['PUT', '/instance/update/a%20b'],
        ['POST', '/webhook/set/%2e%2e%5Cwin'],
        ['POST', '/message/sendText/..%5Cwin']
    ];
    for (const [method, url] of targets) {
        const res = await fetch(`${baseUrl}${url}`, {
            method,
            headers: { 'content-type': 'application/json' },
            body: method === 'POST' ? JSON.stringify({ number: '1', text: 'x' }) : undefined
        });
        assert.equal(res.status, 400, `${method} ${url} deveria responder 400`);
    }
});

test('Evolution: instanceName inválido no body → 400 sem criar sessão', async () => {
    for (const instanceName of ['../etc', 'foo/bar', '', 'a'.repeat(65), 'a b']) {
        const res = await fetch(`${baseUrl}/instance/create`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ instanceName })
        });
        assert.equal(res.status, 400, `instanceName ${JSON.stringify(instanceName)} deveria responder 400`);
        const body = await res.json().catch(() => null);
        assert.equal(typeof (body && body.error), 'string');
    }
});

test('sessionIds válidos não são bloqueados pela validação (400 só p/ inválidos)', async () => {
    for (const id of VALID_IDS) {
        const res = await fetch(`${baseUrl}/api/${id}/status`);
        assert.notEqual(res.status, 400, `sessão válida ${id} não deveria receber 400`);
        const body = await res.json();
        assert.equal(body.success, true);
    }
    const evo = await fetch(`${baseUrl}/instance/connectionState/default`);
    assert.notEqual(evo.status, 400);
});

test('connectToWhatsApp rejeita sessionId malicioso antes de abrir socket', async () => {
    const original = whatsapp.connectToWhatsApp;
    try {
        // usa a implementação real (não a mockada) para validar a guarda interna
        delete require.cache[require.resolve('../src/whatsapp/connection')];
        const real = require('../src/whatsapp/connection');
        for (const id of ['../etc', 'foo/bar', 'a b']) {
            await assert.rejects(() => real.connectToWhatsApp(id), (err) => err.code === 'INVALID_SESSION_ID');
        }
    } finally {
        // evita vazar listeners SIGINT/SIGTERM ao recarregar o módulo
        delete require.cache[require.resolve('../src/whatsapp/lifecycle')];
        whatsapp.connectToWhatsApp = original;
    }
});
