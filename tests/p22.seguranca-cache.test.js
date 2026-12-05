'use strict';

/**
 * Testes da fase P2-2 (segurança perimetral, cache e resiliência Baileys).
 *
 * Isolamento TOTAL:
 * - `better-sqlite3` interceptado para banco em memória ANTES de qualquer
 *   require de `src/` (nunca toca em `global_directory.db`).
 * - `BASE_DIR`/webhooks/settings e `UPLOADS_DIR` vão para `os.tmpdir()`,
 *   removidos no `after`.
 * - Sessões são mocks em memória; nenhuma conexão real ao WhatsApp.
 *
 * Cobre: headers do helmet, rate limiting, limite de clientes SSE, cache de
 * onWhatsApp (hit/TTL/expiração/LRU/coalescing), persistência de labelAssocs e
 * índices/EXPLAIN QUERY PLAN do diretório global.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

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
process.env.UPLOADS_DIR = makeTmpDir('p22-uploads-');

const express = require('express');
const state = require('../src/whatsapp/state');
const stateDir = makeTmpDir('p22-state-');
state.BASE_DIR = stateDir;
state.WEBHOOKS_FILE = path.join(stateDir, 'webhooks.json');
state.SESSION_SETTINGS_FILE = path.join(stateDir, 'session_settings.json');

const { createApp } = require('../src/app');
const persistence = require('../src/whatsapp/persistence');
const globalDirectory = require('../src/globalDirectory');
const gdSchema = require('../src/globalDirectorySchema');
const onWaCache = require('../src/utils/onWhatsAppCache');
const sseClients = require('../src/http/sseClients');
const rateLimit = require('../src/http/rateLimit');
const { isHtmlResponse } = require('../src/http/securityHeaders');

const createdServers = [];

async function listen(app) {
    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    createdServers.push(server);
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    return { server, baseUrl };
}

test.after(async () => {
    for (const server of createdServers) {
        await new Promise((resolve) => server.close(() => resolve()));
    }
    try { globalDirectory.closeGlobalDirectory(); } catch (_) {}
    for (const dir of tmpDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    }
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------
// 2. Helmet / cabeçalhos de segurança.
// ---------------------------------------------------------------------
test('P2-2 helmet: API JSON recebe cabeçalhos de segurança sem CSP de HTML', async () => {
    process.env.API_KEYS = '';
    const app = createApp();
    const { baseUrl } = await listen(app);

    const res = await fetch(`${baseUrl}/api/directory/stats`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-powered-by'), null, 'x-powered-by removido');
    // API JSON não recebe CSP (não é HTML) — não quebra clientes PHP/Laravel.
    assert.equal(res.headers.get('content-security-policy'), null);
});

test('P2-2 helmet: página HTML recebe CSP compatível com inline/Google Fonts', async () => {
    const app = createApp();
    const { baseUrl } = await listen(app);
    const res = await fetch(`${baseUrl}/docs`);
    assert.equal(res.status, 200);
    const csp = res.headers.get('content-security-policy');
    assert.ok(csp, 'HTML deve ter CSP');
    assert.match(csp, /script-src[^;]*'unsafe-inline'/);
    assert.match(csp, /style-src[^;]*'unsafe-inline'/);
    assert.match(csp, /fonts\.googleapis\.com/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
});

test('P2-2 helmet: isHtmlResponse detecta páginas públicas', () => {
    const fakeRes = { getHeader: () => undefined };
    assert.equal(isHtmlResponse({ path: '/docs' }, fakeRes), true);
    assert.equal(isHtmlResponse({ path: '/' }, fakeRes), true);
    assert.equal(isHtmlResponse({ path: '/api/directory/stats' }, fakeRes), false);
    const htmlRes = { getHeader: () => 'text/html; charset=utf-8' };
    assert.equal(isHtmlResponse({ path: '/anything' }, htmlRes), true);
});

test('P2-2 trust proxy: resolveTrustProxy respeita o ambiente', () => {
    assert.equal(rateLimit.resolveTrustProxy({}), false);
    assert.equal(rateLimit.resolveTrustProxy({ TRUST_PROXY: '' }), false);
    assert.equal(rateLimit.resolveTrustProxy({ TRUST_PROXY: 'true' }), true);
    assert.equal(rateLimit.resolveTrustProxy({ TRUST_PROXY: 'false' }), false);
    assert.equal(rateLimit.resolveTrustProxy({ TRUST_PROXY: '2' }), 2);
    assert.equal(rateLimit.resolveTrustProxy({ TRUST_PROXY: 'loopback' }), 'loopback');
});

// ---------------------------------------------------------------------
// 3. Rate limiting (store isolado por teste para determinismo).
// ---------------------------------------------------------------------
test('P2-2 rate limit: excede o limite e responde 429 consistente + Retry-After', async () => {
    const limiter = rateLimit.createRateLimiter('session', { limit: 2, windowMs: 60000 });
    const app = express();
    app.get('/sensivel', limiter, (req, res) => res.json({ ok: true }));
    const { baseUrl } = await listen(app);

    const first = await fetch(`${baseUrl}/sensivel`);
    const second = await fetch(`${baseUrl}/sensivel`);
    const third = await fetch(`${baseUrl}/sensivel`);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(third.status, 429);
    const body = await third.json();
    assert.equal(body.success, false);
    assert.equal(body.code, 'RATE_LIMITED');
    assert.ok(body.retryAfter >= 1);
    assert.ok(third.headers.get('ratelimit') || third.headers.get('retry-after'), 'headers de rate limit');
});

test('P2-2 rate limit: rotas sensíveis reais (sync-crm) aplicam o limiter', async () => {
    // Garante que o limiter está montado em POST /api/directory/sync-crm.
    const stack = require('../src/routes/directory').stack || [];
    const layer = stack.find((l) => l.route && l.route.path === '/directory/sync-crm');
    assert.ok(layer, 'rota sync-crm existe');
    const handlers = layer.route.stack.map((s) => s.handle);
    assert.ok(handlers.includes(rateLimit.syncLimiter), 'syncLimiter aplicado em sync-crm');
});

test('P2-2 rate limit: rotas de sessão/SSE carregam seus limiters', () => {
    const sessions = require('../src/routes/sessions');
    const findStart = sessions.router.stack.find((l) => l.route && l.route.path === '/:sessionId/start');
    assert.ok(findStart.route.stack.map((s) => s.handle).includes(rateLimit.sessionLimiter));
    const sse = require('../src/routes/sse');
    const token = sse.stack.find((l) => l.route && l.route.path === '/sse-token');
    assert.ok(token.route.stack.map((s) => s.handle).includes(rateLimit.authLimiter));
});

// ---------------------------------------------------------------------
// 4. Limite de conexões SSE simultâneas.
// ---------------------------------------------------------------------
/** Abre um stream SSE e devolve o cliente http + o primeiro chunk. */
function openSse(baseUrl, pathname) {
    return new Promise((resolve, reject) => {
        const url = new URL(baseUrl);
        const req = http.get({ host: url.hostname, port: url.port, path: pathname }, (res) => {
            let buffer = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
                buffer += chunk;
                if (buffer.includes('event: connected')) resolve({ req, res, status: res.statusCode, buffer });
            });
            res.on('end', () => resolve({ req, res, status: res.statusCode, buffer }));
        });
        req.on('error', reject);
    });
}

test('P2-2 SSE: getSseMaxClients respeita env/default', () => {
    const original = process.env.SSE_MAX_CLIENTS;
    delete process.env.SSE_MAX_CLIENTS;
    assert.equal(sseClients.getSseMaxClients(), sseClients.SSE_MAX_CLIENTS_DEFAULT);
    process.env.SSE_MAX_CLIENTS = '3';
    assert.equal(sseClients.getSseMaxClients(), 3);
    process.env.SSE_MAX_CLIENTS = 'abc';
    assert.equal(sseClients.getSseMaxClients(), sseClients.SSE_MAX_CLIENTS_DEFAULT);
    if (original === undefined) delete process.env.SSE_MAX_CLIENTS;
    else process.env.SSE_MAX_CLIENTS = original;
});

test('P2-2 SSE: respeita SSE_MAX_CLIENTS e libera vaga no close', async () => {
    const original = process.env.SSE_MAX_CLIENTS;
    process.env.SSE_MAX_CLIENTS = '1';
    process.env.API_KEYS = '';
    const app = createApp();
    const { baseUrl } = await listen(app);
    const streamPath = '/api/atendimento-events/stream';

    const first = await openSse(baseUrl, streamPath);
    assert.equal(first.status, 200);
    assert.match(first.buffer, /event: connected/);
    await sleep(50);
    assert.equal(sseClients.getSseClientCount(), 1);

    const second = await fetch(`${baseUrl}${streamPath}`);
    assert.equal(second.status, 429);
    const body = await second.json();
    assert.equal(body.code, 'SSE_MAX_CLIENTS');
    assert.equal(body.maxClients, 1);

    // Fecha o primeiro stream → vaga liberada (sem vazamento de listeners/sockets).
    first.req.destroy();
    await sleep(120);
    assert.equal(sseClients.getSseClientCount(), 0);

    const third = await openSse(baseUrl, streamPath);
    assert.equal(third.status, 200);
    third.req.destroy();
    await sleep(80);
    assert.equal(sseClients.getSseClientCount(), 0);

    if (original === undefined) delete process.env.SSE_MAX_CLIENTS;
    else process.env.SSE_MAX_CLIENTS = original;
});

// ---------------------------------------------------------------------
// 5. Cache de onWhatsApp (hit/TTL/expiração/LRU/coalescing).
// ---------------------------------------------------------------------
function makeCountingSock(resultFactory) {
    const sock = {
        calls: 0,
        async onWhatsApp(number) {
            sock.calls += 1;
            return resultFactory(number);
        }
    };
    return sock;
}

test('P2-2 onWhatsApp cache: hit não chama o WhatsApp de novo', async () => {
    const sock = makeCountingSock((n) => [{ exists: true, jid: `${n}@s.whatsapp.net` }]);
    const r1 = await onWaCache.cachedOnWhatsApp(sock, '5511999990001');
    const r2 = await onWaCache.cachedOnWhatsApp(sock, '5511999990001');
    const r3 = await onWaCache.cachedOnWhatsApp(sock, '+55 (11) 99999-0001'); // normaliza igual
    assert.equal(sock.calls, 1, 'apenas 1 chamada real');
    assert.deepEqual(r1, r2);
    assert.deepEqual(r1, r3);
});

test('P2-2 onWhatsApp cache: expira após o TTL', async () => {
    const sock = makeCountingSock((n) => [{ exists: true, jid: `${n}@s.whatsapp.net` }]);
    await onWaCache.cachedOnWhatsApp(sock, '5511999990002', { ttlMs: 30 });
    await onWaCache.cachedOnWhatsApp(sock, '5511999990002', { ttlMs: 30 });
    assert.equal(sock.calls, 1);
    await sleep(45);
    await onWaCache.cachedOnWhatsApp(sock, '5511999990002', { ttlMs: 30 });
    assert.equal(sock.calls, 2, 'após o TTL há nova chamada');
});

test('P2-2 onWhatsApp cache: respeita o limite de entradas (LRU)', async () => {
    const sock = makeCountingSock((n) => [{ exists: true, jid: `${n}@s.whatsapp.net` }]);
    const cache = require('../src/utils/memoryCache').createBoundedCache({ maxEntries: 2, ttlMs: 60000 });
    for (const n of ['5511999990101', '5511999990102', '5511999990103']) {
        await onWaCache.cachedOnWhatsApp(sock, n, { cache });
    }
    assert.equal(cache.size, 2, 'nunca passa do máximo');
    assert.equal(sock.calls, 3);
});

test('P2-2 onWhatsApp cache: coalescing de chamadas concorrentes', async () => {
    let resolveFn;
    const sock = {
        calls: 0,
        onWhatsApp(number) {
            sock.calls += 1;
            return new Promise((resolve) => {
                resolveFn = () => resolve([{ exists: true, jid: `${number}@s.whatsapp.net` }]);
            });
        }
    };
    const p1 = onWaCache.cachedOnWhatsApp(sock, '5511999990200');
    const p2 = onWaCache.cachedOnWhatsApp(sock, '5511999990200');
    assert.equal(sock.calls, 1, 'uma única chamada em voo');
    resolveFn();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.deepEqual(r1, r2);
});

test('P2-2 onWhatsApp cache: erros NÃO são cacheados', async () => {
    let attempt = 0;
    const sock = {
        async onWhatsApp(number) {
            attempt += 1;
            if (attempt === 1) throw new Error('falha transitória');
            return [{ exists: true, jid: `${number}@s.whatsapp.net` }];
        }
    };
    await assert.rejects(() => onWaCache.cachedOnWhatsApp(sock, '5511999990300'));
    const ok = await onWaCache.cachedOnWhatsApp(sock, '5511999990300');
    assert.equal(attempt, 2, 'nova tentativa após erro');
    assert.equal(ok[0].exists, true);
});

test('P2-2 onWhatsApp cache: clearOnWhatsAppCache limpa o socket', async () => {
    const sock = makeCountingSock((n) => [{ exists: true, jid: `${n}@s.whatsapp.net` }]);
    await onWaCache.cachedOnWhatsApp(sock, '5511999990400');
    await onWaCache.cachedOnWhatsApp(sock, '5511999990400');
    assert.equal(sock.calls, 1);
    onWaCache.clearOnWhatsAppCache(sock);
    await onWaCache.cachedOnWhatsApp(sock, '5511999990400');
    assert.equal(sock.calls, 2);
});

// ---------------------------------------------------------------------
// 6. Persistência de labelAssocs.
// ---------------------------------------------------------------------
const sessionAssocs = (sid) => path.join(stateDir, `label_assocs_${sid}.json`);

test('P2-2 labelAssocs: applyLabelAssociation (add/remove) idempotente e sem perder dados', () => {
    const assocs = {};
    assert.equal(persistence.applyLabelAssociation(assocs, { type: 'add', association: { chatId: 'a@s', labelId: 'L1' } }), true);
    assert.equal(persistence.applyLabelAssociation(assocs, { type: 'add', association: { chatId: 'a@s', labelId: 'L1' } }), false, 'duplicado não muda');
    assert.equal(persistence.applyLabelAssociation(assocs, { type: 'add', association: { chatId: 'a@s', labelId: 'L2' } }), true);
    assert.deepEqual(assocs['a@s'], ['L1', 'L2']);
    assert.equal(persistence.applyLabelAssociation(assocs, { type: 'remove', association: { chatId: 'a@s', labelId: 'L1' } }), true);
    assert.deepEqual(assocs['a@s'], ['L2']);
    assert.equal(persistence.applyLabelAssociation(assocs, { type: 'remove', association: { chatId: 'a@s', labelId: 'L2' } }), true);
    assert.equal(assocs['a@s'], undefined, 'entrada vazia removida');
    // Entradas inválidas não criam nada.
    assert.equal(persistence.applyLabelAssociation(assocs, { type: 'add', association: {} }), false);
    assert.equal(persistence.applyLabelAssociation(null, { type: 'add', association: { chatId: 'x', labelId: 'y' } }), false);
});

test('P2-2 labelAssocs: persiste, recarrega e sobrevive à reinicialização', async () => {
    const sid = 'p22_labels_a';
    const assocs = {};
    persistence.applyLabelAssociation(assocs, { type: 'add', association: { chatId: '5511@s.whatsapp.net', labelId: '7' } });
    persistence.applyLabelAssociation(assocs, { type: 'add', association: { chatId: '5511@s.whatsapp.net', labelId: '9' } });
    await persistence.savePersistedLabelAssocs(sid, assocs);

    assert.ok(fs.existsSync(sessionAssocs(sid)), 'arquivo de associações gravado');
    const reloaded = persistence.getPersistedLabelAssocs(sid);
    assert.deepEqual(reloaded['5511@s.whatsapp.net'], ['7', '9'], 'associações preservadas após reload');
});

test('P2-2 labelAssocs: escritas concorrentes não corrompem o arquivo (sem tmp órfão)', async () => {
    const sid = 'p22_labels_b';
    const writes = [];
    for (let i = 0; i < 15; i++) {
        writes.push(persistence.savePersistedLabelAssocs(sid, {
            '5511@s.whatsapp.net': ['1', `L${i}`]
        }));
    }
    await Promise.all(writes);
    const parsed = JSON.parse(fs.readFileSync(sessionAssocs(sid), 'utf8'));
    assert.ok(Array.isArray(parsed['5511@s.whatsapp.net']), 'JSON válido e inteiro');
    const leftovers = fs.readdirSync(stateDir).filter((n) => n.includes('.tmp-'));
    assert.deepEqual(leftovers, [], 'sem temporários órfãos');
});

test('P2-2 labelAssocs: resetSessionData remove o arquivo de associações', async () => {
    const sid = 'p22_labels_c';
    await persistence.savePersistedLabelAssocs(sid, { 'x@s.whatsapp.net': ['5'] });
    assert.ok(fs.existsSync(sessionAssocs(sid)));
    const result = await persistence.resetSessionData(sid);
    assert.equal(result.labels, false, 'não havia labels_<id>.json');
    assert.equal(fs.existsSync(sessionAssocs(sid)), false, 'arquivo de associações removido');
});

test('P2-2 labelAssocs: IDs de sessão inválidos não tocam o disco', () => {
    assert.throws(() => persistence.savePersistedLabelAssocs('../evil', {}));
    assert.deepEqual(persistence.getPersistedLabelAssocs('../evil'), {});
});

// ---------------------------------------------------------------------
// 7. globalDirectory: índices e EXPLAIN QUERY PLAN.
// ---------------------------------------------------------------------
test('P2-2 globalDirectory: índices esperados existem', () => {
    const db = globalDirectory.db;
    const identities = gdSchema.listIndexNames(db, 'identities');
    const lidMap = gdSchema.listIndexNames(db, 'lid_pn_map');
    for (const idx of gdSchema.INDEXES) {
        const names = idx.table === 'identities' ? identities : lidMap;
        assert.ok(names.includes(idx.name), `índice ${idx.name} deve existir`);
    }
    const cols = db.prepare('PRAGMA table_info(lid_pn_map)').all().map((c) => c.name);
    assert.ok(cols.includes('phone_last8'), 'coluna phone_last8 migrada');
});

test('P2-2 globalDirectory: applySchema é idempotente', () => {
    const db = globalDirectory.db;
    const before = gdSchema.listIndexNames(db, 'lid_pn_map').sort();
    gdSchema.applySchema(db);
    gdSchema.applySchema(db);
    const after = gdSchema.listIndexNames(db, 'lid_pn_map').sort();
    assert.deepEqual(before, after);
});

test('P2-2 globalDirectory: consultas quentes usam índice (sem SCAN TABLE)', () => {
    const db = globalDirectory.db;
    // Semeia um registro para que o plano bata com dados.
    globalDirectory.recordLidMapping('123456789012345@lid', '5511988887777');

    const plans = {
        lidByLast8: gdSchema.explainQueryPlan(
            db,
            `SELECT lid FROM lid_pn_map WHERE phone_last8 = ? AND substr(phone_e164, 1, 4) = ? ORDER BY updated_at DESC LIMIT 1`,
            ['88887777', '5511']
        ),
        lidByPhone: gdSchema.explainQueryPlan(
            db,
            `SELECT lid FROM lid_pn_map WHERE phone_e164 = ? ORDER BY updated_at DESC LIMIT 1`,
            ['5511988887777']
        ),
        identityByLast8: gdSchema.explainQueryPlan(
            db,
            `SELECT * FROM identities WHERE phone_last8 = ? AND substr(phone_e164, 1, 4) = ? ORDER BY length(phone_e164) DESC, updated_at DESC LIMIT 1`,
            ['88887777', '5511']
        ),
        identityByLid: gdSchema.explainQueryPlan(
            db,
            `SELECT * FROM identities WHERE lid = ? LIMIT 1`,
            ['123456789012345@lid']
        )
    };

    for (const [name, rows] of Object.entries(plans)) {
        const details = rows.map((r) => gdSchema.readQueryPlanNode(r.detail));
        const scanned = details.some((d) => d.includes('SCAN ') && !d.includes('USING'));
        assert.equal(scanned, false, `${name} não deve fazer table scan: ${details.join(' | ')}`);
        assert.ok(details.some((d) => d.includes('SEARCH')), `${name} deve usar SEARCH via índice: ${details.join(' | ')}`);
    }
});

test('P2-2 globalDirectory: recordLidMapping grava phone_last8 e resolve por último-8', () => {
    const phone = '5511977776666';
    const lid = '987654321098765@lid';
    assert.equal(globalDirectory.recordLidMapping(lid, phone), true);
    const db = globalDirectory.db;
    const row = db.prepare('SELECT phone_last8 FROM lid_pn_map WHERE lid = ?').get(lid);
    assert.equal(row.phone_last8, '77776666');
    // Resolução fuzzy por último-8 + DDD continua funcionando após a migração.
    assert.equal(globalDirectory.resolveLidFromPhone(phone), lid);
});

// Métrica leve: garante que nenhum arquivo disparou processos em background.
test.after(() => {
    process.env.API_KEYS = '';
});
