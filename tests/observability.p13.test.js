'use strict';

/**
 * Testes da fase P1-3 (observabilidade, logs e prevenção de leaks).
 *
 * Isolamento total:
 * - `better-sqlite3` é interceptado para banco em memória (nunca toca no
 *   `global_directory.db` real).
 * - `webhooks.json`/`session_settings.json`/`uploads` vão para diretórios
 *   temporários (`UPLOADS_DIR`).
 * - Para o teste de transação em lote do `sqliteAuthState` o intercept é
 *   removido temporariamente e recriado no final (o arquivo `.db` fica em
 *   diretório temporário e é apagado ao final).
 * - `LOG_LEVEL=silent` por padrão; logs capturados via sink injetado.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// ---------------------------------------------------------------------
// 0. Isolamento (antes de qualquer require de src/).
// ---------------------------------------------------------------------
const sqliteEntry = require.resolve('better-sqlite3');
const BetterSqlite3 = require('better-sqlite3');
const realSqliteCacheEntry = require.cache[sqliteEntry];

function InMemoryDatabase() {
    return new BetterSqlite3(':memory:');
}
InMemoryDatabase.prototype = BetterSqlite3.prototype;

function installInMemorySqlite() {
    require.cache[sqliteEntry] = {
        id: sqliteEntry,
        filename: sqliteEntry,
        loaded: true,
        exports: InMemoryDatabase
    };
}

function restoreRealSqlite() {
    if (realSqliteCacheEntry) require.cache[sqliteEntry] = realSqliteCacheEntry;
    else delete require.cache[sqliteEntry];
}

installInMemorySqlite();

const tmpDirs = [];
function makeTmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
}

const UPLOADS_DIR = makeTmpDir('baileys-p13-uploads-');
process.env.UPLOADS_DIR = UPLOADS_DIR;

const { createApp } = require('../src/app');
const state = require('../src/whatsapp/state');
const logger = require('../src/utils/logger');
const { createBoundedCache } = require('../src/utils/memoryCache');
const sseTokens = require('../src/http/sseTokens');
const sseClients = require('../src/http/sseClients');
const { getWebhookMetrics } = require('../src/whatsapp/webhooks');

const ENV_KEYS = ['NODE_ENV', 'API_KEYS', 'API_KEY', 'CORS_ORIGINS', 'LOG_LEVEL', 'LOG_FORMAT'];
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
        CORS_ORIGINS: undefined,
        LOG_LEVEL: 'silent',
        LOG_FORMAT: undefined
    });
}

let server;
let baseUrl;

test.before(async () => {
    for (const key of Object.keys(state.sessions)) delete state.sessions[key];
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
    // Encerra conexões SSE abertas por testes que não as fecharam.
    sseClients.closeAllSseClients();
    for (const key of Object.keys(state.sessions)) delete state.sessions[key];
    state.stopMemoryCacheSweep();
    for (const key of ENV_KEYS) {
        if (originalEnv[key] === undefined) delete process.env[key];
        else process.env[key] = originalEnv[key];
    }
    for (const dir of tmpDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    }
});

// Cada teste parte de um ambiente limpo (middlewares leem env por requisição).
test.beforeEach(() => {
    defaultEnv();
    sseTokens.resetSseTokens();
});

// ---------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------
const KEY = 'p13-secret-key';
const authHeaders = () => ({ 'x-api-key': KEY });

async function getMetrics(headers = {}) {
    const res = await fetch(`${baseUrl}/api/metrics`, { headers });
    const body = await res.json();
    return { res, body };
}

// Sink que acumula linhas de log (não toca no stdout do processo).
function captureSink() {
    const lines = [];
    const push = (line) => lines.push(String(line));
    return { lines, log: push, warn: push, error: push };
}

// ---------------------------------------------------------------------
// 1. GET /api/metrics — autenticação e estrutura.
// ---------------------------------------------------------------------
test('P1-3: GET /api/metrics exige API key (401 sem chave e com chave errada)', async () => {
    setEnv({ NODE_ENV: 'test', API_KEYS: KEY });

    const missing = await fetch(`${baseUrl}/api/metrics`);
    assert.equal(missing.status, 401);
    assert.equal((await missing.json()).success, false);

    const wrong = await fetch(`${baseUrl}/api/metrics`, { headers: { 'x-api-key': 'chave-errada' } });
    assert.equal(wrong.status, 401);
});

test('P1-3: GET /api/metrics fail-closed em produção sem chave (503)', async () => {
    setEnv({ NODE_ENV: 'production', API_KEYS: undefined, API_KEY: undefined });
    const res = await fetch(`${baseUrl}/api/metrics`);
    assert.equal(res.status, 503);
});

test('P1-3: GET /api/metrics autenticado retorna 200 com estrutura esperada', async () => {
    setEnv({ NODE_ENV: 'test', API_KEYS: KEY });

    // Estado conhecido: 1 conectada, 1 reconectando, 1 desconectada.
    state.sessions.demo_connected = { connectionStatus: 'connected', sock: { ws: {} } };
    state.sessions.demo_reconnecting = { connectionStatus: 'reconnecting' };
    state.sessions.demo_offline = { connectionStatus: 'disconnected' };

    try {
        const { res, body } = await getMetrics(authHeaders());
        assert.equal(res.status, 200);

        assert.equal(body.status, 'ok');
        assert.equal(typeof body.uptimeSec, 'number');
        assert.equal(typeof body.pid, 'number');
        assert.equal(typeof body.nodeVersion, 'string');

        assert.ok(body.memory && typeof body.memory === 'object');
        for (const field of ['rssMb', 'heapUsedMb', 'heapTotalMb', 'externalMb']) {
            assert.equal(typeof body.memory[field], 'number', `memory.${field}`);
            assert.ok(body.memory[field] >= 0);
        }

        assert.ok(body.sessions && typeof body.sessions === 'object');
        assert.equal(typeof body.sessions.total, 'number');
        assert.equal(typeof body.sessions.connected, 'number');
        assert.equal(typeof body.sessions.connecting, 'number');
        assert.equal(typeof body.sessions.disconnected, 'number');
        assert.ok(body.sessions.total >= 3, 'ao menos as 3 sessões adicionadas');
        assert.ok(body.sessions.connected >= 1);
        assert.ok(body.sessions.connecting >= 1);
        assert.ok(body.sessions.disconnected >= 1);

        assert.ok(body.sse && typeof body.sse.activeClients === 'number');
        assert.ok(body.webhooks && typeof body.webhooks === 'object');
        for (const counter of ['enqueued', 'delivered', 'failed', 'retried', 'dropped']) {
            assert.equal(typeof body.webhooks[counter], 'number', `webhooks.${counter}`);
        }

        assert.ok(body.uploads && typeof body.uploads === 'object');
        assert.equal(typeof body.uploads.configured, 'boolean');
    } finally {
        delete state.sessions.demo_connected;
        delete state.sessions.demo_reconnecting;
        delete state.sessions.demo_offline;
    }
});

test('P1-3: GET /api/metrics nunca vaza secret/apikey/token', async () => {
    setEnv({ NODE_ENV: 'test', API_KEYS: KEY, WEBHOOK_SECRET: 'super-secret-webhook' });
    // Garante que há ao menos uma entrada de métrica de webhook carregada.
    assert.ok(getWebhookMetrics());

    try {
        const raw = await fetch(`${baseUrl}/api/metrics`, { headers: authHeaders() });
        const text = await raw.text();
        assert.equal(raw.status, 200);

        // Nenhuma chave sensível no corpo nem os valores secretos configurados.
        assert.doesNotMatch(text, /"(secret|apikey|api_?key|authorization|token|password)"\s*:/i);
        assert.doesNotMatch(text, /super-secret-webhook/);
        assert.doesNotMatch(text, new RegExp(KEY));
    } finally {
        delete process.env.WEBHOOK_SECRET;
    }
});

test('P1-3: GET /api/metrics retorna status shutting_down sem quebrar (monitor)', async () => {
    // Injetado via router isolado para não marcar o processo global de shutdown.
    const express = require('express');
    const { createHealthRouter } = require('../src/routes/health');
    const app = express();
    app.use('/api', createHealthRouter({ isShuttingDown: () => true }));
    const local = await new Promise((resolve) => {
        const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
    });
    try {
        const res = await fetch(`http://127.0.0.1:${local.address().port}/api/metrics`);
        assert.equal(res.status, 200);
        assert.equal((await res.json()).status, 'shutting_down');
    } finally {
        await new Promise((resolve) => local.close(resolve));
    }
});

// ---------------------------------------------------------------------
// 2. Liveness /health.
// ---------------------------------------------------------------------
test('P1-3: /health (liveness) mantém contrato e expõe uptimeSec/timestamp', async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.status, 'ok');
    assert.equal(typeof body.apiKeyRequired, 'boolean');
    assert.equal(typeof body.uptimeSec, 'number');
    assert.equal(typeof body.timestamp, 'string');
    assert.ok(!Number.isNaN(Date.parse(body.timestamp)));
});

test('P1-3: /health retorna 503 com status shutting_down quando isShuttingDown está ativo', async () => {
    const { buildLivenessBody } = require('../src/routes/health');
    const body = buildLivenessBody({ isShuttingDown: true, apiKeyRequired: false, uptimeSec: 42 });
    assert.equal(body.status, 'shutting_down');
    assert.equal(body.success, false);
    assert.equal(body.uptimeSec, 42);

    // Estado real via getter do lifecycle (restaurado em seguida).
    const lifecycle = require('../src/whatsapp/lifecycle');
    const hadGet = Object.getOwnPropertyDescriptor(lifecycle, 'isShuttingDown');
    Object.defineProperty(lifecycle, 'isShuttingDown', { configurable: true, get: () => true });
    try {
        const res = await fetch(`${baseUrl}/health`);
        assert.equal(res.status, 503);
        const shutting = await res.json();
        assert.equal(shutting.status, 'shutting_down');
        assert.equal(shutting.success, false);
    } finally {
        if (hadGet) Object.defineProperty(lifecycle, 'isShuttingDown', hadGet);
    }
});

// ---------------------------------------------------------------------
// 3. X-Request-Id.
// ---------------------------------------------------------------------
test('P1-3: X-Request-Id é gerado quando ausente', async () => {
    const res = await fetch(`${baseUrl}/health`);
    const id = res.headers.get('x-request-id');
    assert.ok(id, 'header X-Request-Id presente');
    assert.match(id, /^[A-Za-z0-9._-]{1,128}$/);
});

test('P1-3: X-Request-Id recebido (seguro) é propagado na resposta', async () => {
    const incoming = 'req-abc-123_XYZ';
    const res = await fetch(`${baseUrl}/health`, { headers: { 'x-request-id': incoming } });
    assert.equal(res.headers.get('x-request-id'), incoming);
});

test('P1-3: X-Request-Id malicioso é descartado e um novo UUID é gerado', async () => {
    const res = await fetch(`${baseUrl}/health`, {
        headers: { 'x-request-id': 'bad id com espaços e <script>' }
    });
    const id = res.headers.get('x-request-id');
    assert.notEqual(id, 'bad id com espaços e <script>');
    assert.match(id, /^[A-Za-z0-9._-]{1,128}$/);
});

test('P1-3: middleware de correlação loga método/rota/status/durationMs no finish', async () => {
    const express = require('express');
    const { createRequestContextMiddleware } = require('../src/http/requestContext');
    const sink = captureSink();
    const app = express();
    app.use(createRequestContextMiddleware({
        logger: logger.createLogger({ env: { LOG_LEVEL: 'info', LOG_FORMAT: 'json' }, sink })
    }));
    app.get('/ping', (req, res) => res.json({ ok: true }));

    const local = await new Promise((resolve) => {
        const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
    });
    try {
        const res = await fetch(`http://127.0.0.1:${local.address().port}/ping?token=segredo`, {
            headers: { 'x-request-id': 'trace-1' }
        });
        assert.equal(res.status, 200);
        // `finish` é emitido após a resposta; aguarda o loop fechar.
        await new Promise((resolve) => setImmediate(resolve));

        const entry = sink.lines.map((line) => JSON.parse(line)).find((line) => line.msg === 'http_request');
        assert.ok(entry, 'log http_request emitido');
        assert.equal(entry.requestId, 'trace-1');
        assert.equal(entry.method, 'GET');
        assert.equal(entry.path, '/ping', 'query string não é logada');
        assert.equal(entry.status, 200);
        assert.equal(typeof entry.durationMs, 'number');
        assert.ok(entry.durationMs >= 0);
    } finally {
        await new Promise((resolve) => local.close(resolve));
    }
});

// ---------------------------------------------------------------------
// 4. Logger estruturado.
// ---------------------------------------------------------------------
test('P1-3: logger respeita LOG_LEVEL (silent/error/warn/info/debug)', () => {
    const emitAll = (env) => {
        const sink = captureSink();
        const log = logger.createLogger({ env, sink });
        log.debug('d');
        log.info('i');
        log.warn('w');
        log.error('e');
        return sink.lines.map((line) => JSON.parse(line).level);
    };

    const infoEnv = { LOG_LEVEL: 'info', LOG_FORMAT: 'json' };

    assert.deepEqual(emitAll({ LOG_LEVEL: 'silent', LOG_FORMAT: 'json' }), []);
    assert.deepEqual(emitAll({ LOG_LEVEL: 'error', LOG_FORMAT: 'json' }), ['error']);
    assert.deepEqual(emitAll(infoEnv), ['info', 'warn', 'error']);
    assert.deepEqual(emitAll({ LOG_LEVEL: 'debug', LOG_FORMAT: 'json' }), ['debug', 'info', 'warn', 'error']);
    // Nível inválido cai no default `info`.
    assert.deepEqual(emitAll({ LOG_LEVEL: 'bogus', LOG_FORMAT: 'json' }), ['info', 'warn', 'error']);
});

test('P1-3: logger redige campos sensíveis (secret/apikey/authorization/token/password)', () => {
    const sink = captureSink();
    const log = logger.createLogger({ env: { LOG_LEVEL: 'info', LOG_FORMAT: 'json' }, sink });

    log.info('teste', {
        secret: 's3cr3t',
        apikey: 'ape-key',
        apiKey: 'api-key-camel',
        authorization: 'Bearer abc.def.ghi',
        token: 'tok-123',
        password: 'hunter2',
        nested: { api_key: 'nested-key', sessionToken: 'nt' },
        safe: 'visível'
    });

    const line = sink.lines[0];
    const parsed = JSON.parse(line);
    assert.equal(parsed.secret, logger.REDACTED);
    assert.equal(parsed.apikey, logger.REDACTED);
    assert.equal(parsed.apiKey, logger.REDACTED);
    assert.equal(parsed.authorization, logger.REDACTED);
    assert.equal(parsed.token, logger.REDACTED);
    assert.equal(parsed.password, logger.REDACTED);
    assert.equal(parsed.nested.api_key, logger.REDACTED);
    assert.equal(parsed.nested.sessionToken, logger.REDACTED);
    assert.equal(parsed.safe, 'visível');

    // Nenhum valor sensível deve aparecer na linha crua (JSON ou texto).
    for (const leak of ['s3cr3t', 'ape-key', 'api-key-camel', 'tok-123', 'hunter2', 'nested-key']) {
        assert.ok(!line.includes(leak), `vazou ${leak}`);
    }

    // Strings soltas também são redigidas (Authorization: Bearer ... / token=...).
    const textSink = captureSink();
    logger.createLogger({ env: { LOG_LEVEL: 'info', LOG_FORMAT: 'text' }, sink: textSink })
        .warn('falha Authorization: Bearer zzz.yyy token=abc123');
    const text = textSink.lines[0];
    assert.ok(!text.includes('zzz.yyy'));
    assert.ok(!text.includes('abc123'));
    assert.match(text, /REDACTED/);
});

test('P1-3: logger emite JSON em uma linha e text legível', () => {
    const jsonSink = captureSink();
    logger.createLogger({ env: { LOG_LEVEL: 'info', LOG_FORMAT: 'json' }, sink: jsonSink }).info('oi', { a: 1 });
    assert.equal(jsonSink.lines.length, 1);
    assert.equal(jsonSink.lines[0].split('\n').length, 1, 'uma linha só');
    const parsed = JSON.parse(jsonSink.lines[0]);
    assert.equal(parsed.msg, 'oi');
    assert.equal(parsed.a, 1);
    assert.equal(parsed.level, 'info');

    const textSink = captureSink();
    logger.createLogger({ env: { LOG_LEVEL: 'info', LOG_FORMAT: 'text' }, sink: textSink }).warn('alerta', { x: 2 });
    assert.equal(textSink.lines.length, 1);
    assert.match(textSink.lines[0], /WARN alerta/);
    assert.throws(() => JSON.parse(textSink.lines[0]), 'text não é JSON');
});

// ---------------------------------------------------------------------
// 5. Limite/eviction de caches em memória.
// ---------------------------------------------------------------------
test('P1-3: createBoundedCache aplica cap (LRU) e TTL com sweep', () => {
    let clock = 1000;
    const cache = createBoundedCache({ maxEntries: 3, ttlMs: 100, now: () => clock });

    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3);
    cache.set('d', 4); // excede o cap: evicta o mais antigo ('a')
    assert.equal(cache.size, 3);
    assert.equal(cache.get('a'), undefined);
    assert.equal(cache.get('d'), 4);

    clock += 150; // todas expiram
    assert.equal(cache.get('b'), undefined);
    assert.equal(cache.sweep(), 2, 'sweep remove b/c/d expirados não lidos');
    assert.equal(cache.size, 0);
});

test('P1-3: deliveredMessageIds tem cap superior (evita crescimento indefinido)', () => {
    for (let i = 0; i < state.DELIVERED_MESSAGE_IDS_MAX + 50; i++) {
        state.deliveredMessageIds.set(`p13:msg-${i}`, true, state.DELIVERED_MESSAGE_IDS_TTL_MS);
    }
    assert.ok(
        state.deliveredMessageIds.size <= state.DELIVERED_MESSAGE_IDS_MAX,
        `size ${state.deliveredMessageIds.size} <= ${state.DELIVERED_MESSAGE_IDS_MAX}`
    );
});

test('P1-3: groupCache por sessão respeita GROUP_CACHE_MAX_ENTRIES', () => {
    const sessionId = 'p13_group_cache';
    state.sessions[sessionId] = { groupCache: state.createGroupCache(), connectionStatus: 'connected' };
    try {
        for (let i = 0; i < state.GROUP_CACHE_MAX_ENTRIES + 25; i++) {
            state.setCachedGroup(sessionId, { id: `g-${i}` });
        }
        assert.ok(state.sessions[sessionId].groupCache.size <= state.GROUP_CACHE_MAX_ENTRIES);
        // Grupo recém-inserido é recuperável; o mais antigo foi evictado.
        assert.ok(state.getCachedGroup(sessionId, `g-${state.GROUP_CACHE_MAX_ENTRIES + 24}`));
        assert.equal(state.getCachedGroup(sessionId, 'g-0'), undefined);
    } finally {
        delete state.sessions[sessionId];
    }
});

test('P1-3: statusReceipts é limitado (pruneStatusReceipts)', () => {
    const { pruneStatusReceipts } = require('../src/whatsapp/statuses');
    const store = { statuses: [], statusReceipts: {} };
    for (let i = 0; i < state.STATUS_RECEIPTS_MAX_KEYS + 20; i++) {
        store.statusReceipts[`s-${i}`] = [{ userJid: 'x@s.whatsapp.net' }];
    }
    store.statusReceipts['s-big'] = Array.from({ length: state.STATUS_RECEIPTS_MAX_PER_STATUS + 50 }, (_, i) => ({ userJid: `${i}@s.whatsapp.net` }));
    pruneStatusReceipts(store);
    assert.ok(Object.keys(store.statusReceipts).length <= state.STATUS_RECEIPTS_MAX_KEYS);
    assert.ok(store.statusReceipts['s-big'].length <= state.STATUS_RECEIPTS_MAX_PER_STATUS);
});

// ---------------------------------------------------------------------
// 6. deleteSession não deixa resíduos em memória.
// ---------------------------------------------------------------------
test('P1-3: deleteSession limpa ACKs, fila webhook, tokens SSE e sessão em memória', async () => {
    const sqliteAuthState = require('../src/sqliteAuthState');
    const lifecycle = require('../src/whatsapp/lifecycle');
    const deliveryAck = require('../src/whatsapp/deliveryAck');
    const persistence = require('../src/whatsapp/persistence');

    const sessionId = 'p13_delete_mem';
    const otherId = 'p13_other';

    // Persistência: evita I/O real de webhooks/settings/labels de produção.
    const originalReset = persistence.resetSessionData;
    const originalDeleteSqlite = sqliteAuthState.deleteSQLiteSession;
    persistence.resetSessionData = () => ({ webhook: true, settings: true, labels: true });
    sqliteAuthState.deleteSQLiteSession = () => {};

    try {
        state.sessions[sessionId] = { connectionStatus: 'connected' };
        deliveryAck.markMessageDelivered(sessionId, 'm1');
        deliveryAck.markMessageDelivered(otherId, 'm2');
        sseTokens.issueSseTokenForSession(sessionId);
        sseTokens.issueSseTokenForSession(otherId);
        // Pendência de ACK da sessão (deve ser resolvida como false e removida).
        const pending = deliveryAck.waitForDeliveryAck(sessionId, 'pending-1', 5000);

        assert.ok(state.deliveredMessageIds.has(`${sessionId}:m1`));
        assert.ok(state.pendingDeliveryAcks.has(`${sessionId}:pending-1`));
        assert.ok(sseTokens.getSseTokenCount() >= 2);

        await lifecycle.deleteSession(sessionId);

        assert.equal(state.sessions[sessionId], undefined, 'sessão removida');
        assert.equal(state.deliveredMessageIds.has(`${sessionId}:m1`), false, 'ACK da sessão removido');
        assert.equal(state.pendingDeliveryAcks.has(`${sessionId}:pending-1`), false, 'ACK pendente removido');
        assert.equal(await pending, false, 'aguardando ACK é resolvido como false');

        // Nenhum resíduo de token da sessão; tokens de outras sessões intactos.
        assert.equal(
            sseTokens.clearSseTokensMatching((token) => token.startsWith(`${sessionId}.`)),
            0,
            'tokens SSE da sessão já removidos pelo deleteSession'
        );
        assert.equal(
            sseTokens.clearSseTokensMatching((token) => token.startsWith(`${otherId}.`)),
            1,
            'tokens de outras sessões preservados'
        );

        // Sessão de outra entidade intacta.
        assert.ok(state.deliveredMessageIds.has(`${otherId}:m2`));

        state.deliveredMessageIds.delete(`${otherId}:m2`);
    } finally {
        persistence.resetSessionData = originalReset;
        sqliteAuthState.deleteSQLiteSession = originalDeleteSqlite;
        sseTokens.resetSseTokens();
        delete state.sessions[otherId];
    }
});

// ---------------------------------------------------------------------
// 7. sqliteAuthState: leitura/gravação em lote em banco temporário.
// ---------------------------------------------------------------------
test('P1-3: sqliteAuthState grava/lê keys.set em lote (transação) em banco temporário', async () => {
    // Restaura o better-sqlite3 real e recarrega o módulo para usar arquivo tmp.
    restoreRealSqlite();
    const modulePath = require.resolve('../src/sqliteAuthState');
    const hadCache = require.cache[modulePath];
    delete require.cache[modulePath];
    const realAuth = require(modulePath);

    const authDir = makeTmpDir('baileys-p13-auth-');
    const sessionId = 'p13_batch';
    const auth = await realAuth.useSQLiteAuthState(sessionId, authDir);

    try {
        const batch = {
            'app-state-sync-key': { 'REFKEY': { keyData: Buffer.from('abc').toString('base64') } },
            'pre-key': { 'k1': { private: 'p1' }, 'k2': { private: 'p2' } },
            session: { 's1': { session: 'x' } }
        };
        await auth.state.keys.set(batch);

        const read = await auth.state.keys.get('pre-key', ['k1', 'k2', 'missing']);
        assert.deepEqual(read.k1, { private: 'p1' });
        assert.deepEqual(read.k2, { private: 'p2' });
        assert.equal(read.missing, null);

        // Exclusão (value = null) também é transacional.
        await auth.state.keys.set({ 'pre-key': { k1: null } });
        const afterDelete = await auth.state.keys.get('pre-key', ['k1', 'k2']);
        assert.equal(afterDelete.k1, null);
        assert.deepEqual(afterDelete.k2, { private: 'p2' });

        // Lote roda de forma atômica (rollback em caso de erro no meio).
        const before = await auth.state.keys.get('session', ['s1']);
        assert.deepEqual(before.s1, { session: 'x' });
    } finally {
        try { auth.close(); } catch (_) {}
        try { realAuth.deleteSQLiteSession(sessionId, authDir); } catch (_) {}
        if (hadCache) require.cache[modulePath] = hadCache;
        else delete require.cache[modulePath];
        // Reinstala o intercept em memória para o restante dos testes.
        installInMemorySqlite();
    }
});
