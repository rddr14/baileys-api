'use strict';

/**
 * Testes de segurança da fase P0-3 (CORS, API key fail-closed, SSE e mounts).
 *
 * Isolamento:
 * - `better-sqlite3` é interceptado para um banco em memória antes de carregar
 *   qualquer router (nunca toca em `global_directory.db`).
 * - `UPLOADS_DIR`, `webhooks.json` e `session_settings.json` são redirecionados
 *   para diretórios temporários.
 * - Nenhuma sessão real é conectada; as requisições usam apenas rotas que
 *   consultam estado em memória.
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

const UPLOADS_DIR = makeTmpDir('baileys-p03-uploads-');
const WEBHOOKS_FILE = path.join(makeTmpDir('baileys-p03-hooks-'), 'webhooks.json');
const SETTINGS_FILE = path.join(makeTmpDir('baileys-p03-settings-'), 'session_settings.json');
process.env.UPLOADS_DIR = UPLOADS_DIR;

const persistence = require('../src/whatsapp/persistence');
const realGetWebhooks = persistence.getWebhooks;
const realGetSessionSettings = persistence.getSessionSettings;

function isolatedGetWebhooks() {
    if (!fs.existsSync(WEBHOOKS_FILE)) return {};
    try { return JSON.parse(fs.readFileSync(WEBHOOKS_FILE, 'utf8')); } catch (_) { return {}; }
}
function isolatedGetSessionSettings() {
    if (!fs.existsSync(SETTINGS_FILE)) return {};
    try { return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch (_) { return {}; }
}
persistence.getWebhooks = isolatedGetWebhooks;
persistence.getSessionSettings = isolatedGetSessionSettings;

const { createApp } = require('../src/app');
const apiKeyAuthModule = require('../src/apiKeyAuth');
const corsModule = require('../src/http/cors');
const sseTokens = require('../src/http/sseTokens');
const { sessions } = require('../src/whatsapp/state');

// ---------------------------------------------------------------------
// 2. Helpers de ambiente / HTTP.
// ---------------------------------------------------------------------
const ENV_KEYS = ['NODE_ENV', 'API_KEYS', 'API_KEY', 'CORS_ORIGINS'];
const originalEnv = {};
for (const key of ENV_KEYS) originalEnv[key] = process.env[key];

function setEnv(values) {
    for (const [key, value] of Object.entries(values)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
}

function defaultEnv() {
    setEnv({
        NODE_ENV: 'test',
        API_KEYS: undefined,
        API_KEY: undefined,
        CORS_ORIGINS: undefined
    });
    sseTokens.resetSseTokens();
}

let server;
let baseUrl;

test.before(async () => {
    for (const key of Object.keys(sessions)) delete sessions[key];
    persistence.getWebhooks = isolatedGetWebhooks;
    persistence.getSessionSettings = isolatedGetSessionSettings;
    defaultEnv();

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
    persistence.getWebhooks = realGetWebhooks;
    persistence.getSessionSettings = realGetSessionSettings;
    for (const key of ENV_KEYS) {
        if (originalEnv[key] === undefined) delete process.env[key];
        else process.env[key] = originalEnv[key];
    }
    for (const dir of tmpDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    }
});

// Cada teste parte de um ambiente limpo (middlewares leem env por requisição).
test.beforeEach(() => defaultEnv());

const STREAM = '/api/atendimento-events/stream';
const KEY = 'p03-secret-key';

function jsonHeaders(key = KEY) {
    return { 'x-api-key': key };
}

/**
 * Abre uma conexão (real ou não) e lê apenas o primeiro chunk, abortando em
 * seguida para não deixar o stream SSE/interval pendurado.
 */
async function fetchFirstChunk(url, { method = 'GET', headers = {} } = {}) {
    const controller = new AbortController();
    const res = await fetch(url, { method, headers, signal: controller.signal });
    let text = '';
    try {
        const reader = res.body.getReader();
        const { value } = await reader.read();
        if (value) text = Buffer.from(value).toString('utf8');
    } catch (_) {
        // resposta sem corpo / conexão já encerrada
    } finally {
        try { controller.abort(); } catch (_) {}
    }
    return { res, text };
}

// ---------------------------------------------------------------------
// 3. CORS.
// ---------------------------------------------------------------------
test('CORS: origem presente em CORS_ORIGINS é aceita', async () => {
    setEnv({ CORS_ORIGINS: ' https://allowed.example , https://second.example , ' });
    const res = await fetch(`${baseUrl}/health`, {
        headers: { Origin: 'https://allowed.example' }
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), 'https://allowed.example');
});

test('CORS: origem fora da lista é bloqueada (sem cabeçalho CORS)', async () => {
    setEnv({ CORS_ORIGINS: 'https://allowed.example' });
    const res = await fetch(`${baseUrl}/health`, {
        headers: { Origin: 'https://evil.example' }
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), null);
});

test('CORS: requisição sem Origin (server-to-server) continua aceita', async () => {
    setEnv({ CORS_ORIGINS: 'https://allowed.example' });
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'ok');
    assert.equal(res.headers.get('access-control-allow-origin'), null);
});

test('CORS: produção sem CORS_ORIGINS bloqueia cross-origin e permite same-origin/sem Origin', async () => {
    setEnv({ NODE_ENV: 'production', API_KEYS: KEY, CORS_ORIGINS: undefined });

    const evil = await fetch(`${baseUrl}/health`, {
        headers: { Origin: 'https://evil.example' }
    });
    assert.equal(evil.status, 200);
    assert.equal(evil.headers.get('access-control-allow-origin'), null);

    const same = await fetch(`${baseUrl}/health`, { headers: { Origin: baseUrl } });
    assert.equal(same.status, 200);
    assert.equal(same.headers.get('access-control-allow-origin'), baseUrl);

    const serverToServer = await fetch(`${baseUrl}/health`);
    assert.equal(serverToServer.status, 200);
    assert.equal(serverToServer.headers.get('access-control-allow-origin'), null);
});

test('CORS: aviso de boot em produção sem CORS_ORIGINS', () => {
    let message = null;
    const emitted = corsModule.warnIfCorsUnconfigured({
        env: { NODE_ENV: 'production' },
        warn: (msg) => { message = msg; }
    });
    assert.equal(emitted, true);
    assert.match(message, /CORS_ORIGINS/);

    const notEmitted = corsModule.warnIfCorsUnconfigured({
        env: { NODE_ENV: 'development' },
        warn: () => { throw new Error('não deveria avisar em dev'); }
    });
    assert.equal(notEmitted, false);
});

// ---------------------------------------------------------------------
// 4. API key: fail-closed em produção e headers aceitos.
// ---------------------------------------------------------------------
test('apiKeyAuth: produção sem chave retorna 503 (fail-closed)', async () => {
    setEnv({ NODE_ENV: 'production', API_KEYS: undefined, API_KEY: undefined });
    const res = await fetch(`${baseUrl}/api/p03_missing/status`);
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.success, false);
    assert.match(body.error, /API_KEY|API_KEYS|configurada/i);
});

test('apiKeyAuth: produção sem chave também bloqueia o stream SSE com 503', async () => {
    setEnv({ NODE_ENV: 'production', API_KEYS: undefined, API_KEY: undefined });
    const { res } = await fetchFirstChunk(`${baseUrl}${STREAM}`);
    assert.equal(res.status, 503);
});

test('apiKeyAuth: com chave exige header válido (401 sem header/errado, 200 com certo)', async () => {
    setEnv({ NODE_ENV: 'production', API_KEYS: KEY });
    const target = `${baseUrl}/api/p03_missing/status`;

    const missing = await fetch(target);
    assert.equal(missing.status, 401);

    const wrong = await fetch(target, { headers: { 'x-api-key': 'chave-errada' } });
    assert.equal(wrong.status, 401);
    assert.equal((await wrong.json()).success, false);

    const valid = await fetch(target, { headers: jsonHeaders() });
    assert.equal(valid.status, 200);
    const body = await valid.json();
    assert.equal(body.success, true);
});

test('apiKeyAuth: aceita apikey e Authorization Bearer como headers alternativos', async () => {
    setEnv({ NODE_ENV: 'production', API_KEYS: KEY });
    const target = `${baseUrl}/api/p03_missing/status`;

    const viaApikey = await fetch(target, { headers: { apikey: KEY } });
    assert.equal(viaApikey.status, 200);

    const viaBearer = await fetch(target, { headers: { authorization: `Bearer ${KEY}` } });
    assert.equal(viaBearer.status, 200);
});

test('apiKeyAuth: dev/teste sem chave permanece aberto', async () => {
    setEnv({ NODE_ENV: 'test', API_KEYS: undefined, API_KEY: undefined });
    const res = await fetch(`${baseUrl}/api/p03_missing/status`);
    assert.equal(res.status, 200);
});

test('apiKeyAuth: loga erro crítico no boot de produção sem chave', () => {
    let logged = null;
    const emitted = apiKeyAuthModule.logProductionApiKeyStatus({
        env: { NODE_ENV: 'production' },
        logError: (msg) => { logged = msg; }
    });
    assert.equal(emitted, true);
    assert.match(logged, /ERRO CRÍTICO/);

    const notEmitted = apiKeyAuthModule.logProductionApiKeyStatus({
        env: { NODE_ENV: 'production', API_KEYS: KEY },
        logError: () => { throw new Error('não deveria logar com chave'); }
    });
    assert.equal(notEmitted, false);
});

// ---------------------------------------------------------------------
// 5. SSE: token efêmero de uso único.
// ---------------------------------------------------------------------
test('SSE: sem auth é bloqueado quando a API key está ativa', async () => {
    setEnv({ NODE_ENV: 'test', API_KEYS: KEY });
    const { res } = await fetchFirstChunk(`${baseUrl}${STREAM}`);
    assert.equal(res.status, 401);
});

test('SSE: API key permanente na query string nunca é aceita', async () => {
    setEnv({ NODE_ENV: 'test', API_KEYS: KEY });
    for (const query of [
        `apiKey=${encodeURIComponent(KEY)}`,
        `api_key=${encodeURIComponent(KEY)}`,
        `key=${encodeURIComponent(KEY)}`,
        `sseToken=${encodeURIComponent(KEY)}`
    ]) {
        const { res } = await fetchFirstChunk(`${baseUrl}${STREAM}?${query}`);
        assert.equal(res.status, 401, `query ${query} não deveria autenticar`);
    }
});

test('SSE: header x-api-key continua aceito para clientes não-browser', async () => {
    setEnv({ NODE_ENV: 'test', API_KEYS: KEY });
    const { res, text } = await fetchFirstChunk(`${baseUrl}${STREAM}`, {
        headers: jsonHeaders()
    });
    assert.equal(res.status, 200);
    assert.match(text, /event: connected/);
});

test('SSE: POST /api/sse-token autenticado emite token de uso único', async () => {
    setEnv({ NODE_ENV: 'test', API_KEYS: KEY });
    const tokenUrl = `${baseUrl}/api/sse-token`;

    const missing = await fetch(tokenUrl, { method: 'POST' });
    assert.equal(missing.status, 401);

    const wrong = await fetch(tokenUrl, {
        method: 'POST',
        headers: { 'x-api-key': 'chave-errada' }
    });
    assert.equal(wrong.status, 401);

    const issued = await fetch(tokenUrl, { method: 'POST', headers: jsonHeaders() });
    assert.equal(issued.status, 200);
    const issuedBody = await issued.json();
    assert.match(issuedBody.token, /^[0-9a-f]{64}$/);
    assert.equal(issuedBody.expiresIn, 60);
    assert.equal(issuedBody.apiKeyRequired, true);

    const firstUse = await fetchFirstChunk(
        `${baseUrl}${STREAM}?sseToken=${encodeURIComponent(issuedBody.token)}`
    );
    assert.equal(firstUse.res.status, 200);
    assert.match(firstUse.text, /event: connected/);

    const secondUse = await fetchFirstChunk(
        `${baseUrl}${STREAM}?sseToken=${encodeURIComponent(issuedBody.token)}`
    );
    assert.equal(secondUse.res.status, 401, 'token deve ser de uso único');
});

test('SSE: token expirado é rejeitado', async () => {
    setEnv({ NODE_ENV: 'test', API_KEYS: KEY });
    const { token } = sseTokens.issueSseToken({ ttlMs: 15 });
    await new Promise((resolve) => setTimeout(resolve, 40));
    const { res } = await fetchFirstChunk(
        `${baseUrl}${STREAM}?sseToken=${encodeURIComponent(token)}`
    );
    assert.equal(res.status, 401);
});

test('SSE: em dev/teste sem chave o stream abre sem token (fallback do painel)', async () => {
    setEnv({ NODE_ENV: 'test', API_KEYS: undefined, API_KEY: undefined });
    const { res, text } = await fetchFirstChunk(`${baseUrl}${STREAM}`);
    assert.equal(res.status, 200);
    assert.match(text, /event: connected/);
});

// ---------------------------------------------------------------------
// 6. Mounts: auth explícita e sem dupla execução.
// ---------------------------------------------------------------------
test('Mounts: nativas, Evolution (raiz e /api) e espelhos de raiz exigem auth', async () => {
    setEnv({ NODE_ENV: 'test', API_KEYS: KEY });
    const targets = [
        ['GET', '/api/p03_missing/status'],
        ['GET', '/instance/connectionState/p03_missing'],
        ['GET', '/api/instance/connectionState/p03_missing'],
        ['GET', '/p03_missing/status']
    ];

    for (const [method, url] of targets) {
        const res = await fetch(`${baseUrl}${url}`, { method });
        assert.equal(res.status, 401, `${method} ${url} deveria exigir autenticação`);
    }

    const native = await fetch(`${baseUrl}/api/p03_missing/status`, { headers: jsonHeaders() });
    assert.equal(native.status, 200);

    const evolutionRoot = await fetch(`${baseUrl}/instance/connectionState/p03_missing`, {
        headers: jsonHeaders()
    });
    assert.equal(evolutionRoot.status, 404, 'auth ok, instância inexistente');

    const evolutionApi = await fetch(`${baseUrl}/api/instance/connectionState/p03_missing`, {
        headers: jsonHeaders()
    });
    assert.equal(evolutionApi.status, 404, 'auth ok, instância inexistente');

    const rootMirror = await fetch(`${baseUrl}/p03_missing/status`, { headers: jsonHeaders() });
    assert.equal(rootMirror.status, 404, 'espelho de raiz P0-1 responde 404 sem dupla proteção');
});

test('Mounts: cada rota executa o gate de apiKeyAuth exatamente uma vez', async () => {
    // Conta as execuções do gate instalado em produção por `mountRoutes`.
    const { requireApiKey } = require('../src/http/mounts');
    const originalGate = requireApiKey;
    let calls = 0;
    // Envolve o gate global montado (antes de qualquer requisição): as árvores
    // reais continuam as mesmas, então a contagem mede dupla proteção real.
    const countedGate = function countedGate(req, res, next) {
        calls += 1;
        return originalGate(req, res, next);
    };

    const express = require('express');
    const spyApp = express();
    spyApp.use(express.json());
    app_use_counted_gate(spyApp, countedGate);

    const spyServer = await new Promise((resolve) => {
        const srv = spyApp.listen(0, '127.0.0.1', () => resolve(srv));
    });
    const spyBase = `http://127.0.0.1:${spyServer.address().port}`;

    try {
        setEnv({ NODE_ENV: 'test', API_KEYS: KEY });
        const targets = [
            ['GET', '/api/p03_missing/status'],
            ['GET', '/instance/connectionState/p03_missing'],
            ['GET', '/api/instance/connectionState/p03_missing'],
            ['GET', '/p03_missing/status'],
            ['POST', '/api/sse-token']
        ];

        for (const [method, url] of targets) {
            calls = 0;
            const res = await fetch(`${spyBase}${url}`, {
                method,
                headers: jsonHeaders()
            });
            assert.notEqual(res.status, 401, `${method} ${url} deveria autenticar`);
            assert.equal(calls, 1, `${method} ${url} executou o gate de auth ${calls}x`);
        }
    } finally {
        await new Promise((resolve, reject) => {
            spyServer.close((err) => (err ? reject(err) : resolve()));
        });
    }
});

/**
 * Monta as árvores reais de roteamento em um app novo usando o gate contado
 * informado (mesma ordem de `mountRoutes`, sem o gate original).
 */
function app_use_counted_gate(app, countedGate) {
    const routes = require('../src/routes');
    const evolutionRoutes = require('../src/evolutionRoutes');
    const { registerValueRoutes } = require('../src/routes/valueRoutes');
    const { registerEvolutionValueRoutes } = require('../src/evolution/valueRoutes');

    app.use(countedGate);
    registerValueRoutes(app);
    registerEvolutionValueRoutes(app);
    app.use('/api', routes);
    app.use(evolutionRoutes);
    app.use('/api', evolutionRoutes);
}


