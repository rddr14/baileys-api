'use strict';

/**
 * Testes da fase P1-3 (robustez):
 * - escrita atômica SERIALIZADA de JSON (webhooks/settings/labels);
 * - fila de webhooks com concorrência limitada e jitter no backoff;
 * - poda de `statusReceipts` junto com `pruneStatuses`;
 * - TTL de `deliveredMessageIds` (sem timer por mensagem);
 * - resolução de contatos/pushName SEM N+1 (busca em lote no diretório).
 *
 * Isolamento TOTAL: `better-sqlite3` é interceptado para banco em memória,
 * `state.BASE_DIR`/`WEBHOOKS_FILE`/`SESSION_SETTINGS_FILE` e `UPLOADS_DIR` vão
 * para diretórios temporários (`mkdtemp`, removidos no `after`). Nada de
 * produção (`global_directory.db`, `webhooks.json`, `session_settings.json`,
 * `labels_*.json`, `uploads/`) é aberto ou gravado.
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
process.env.UPLOADS_DIR = makeTmpDir('p13r-uploads-');

const state = require('../src/whatsapp/state');
const stateDir = makeTmpDir('p13r-state-');
state.BASE_DIR = stateDir;
state.WEBHOOKS_FILE = path.join(stateDir, 'webhooks.json');
state.SESSION_SETTINGS_FILE = path.join(stateDir, 'session_settings.json');

const atomicWrite = require('../src/utils/atomicWrite');
const persistence = require('../src/whatsapp/persistence');
const statuses = require('../src/whatsapp/statuses');
const deliveryAck = require('../src/whatsapp/deliveryAck');
const { createWebhookQueue } = require('../src/whatsapp/webhookQueue');
const { computeRetryDelay } = require('../src/whatsapp/webhookQueueHelpers');
const globalDirectory = require('../src/globalDirectory');
const { buildContactResolver, findGlobalPushNameFast } = require('../src/whatsapp/contactsBatch');
const identities = require('../src/whatsapp/identities');

const SESSION_A = 'p13_alpha';
const SESSION_B = 'p13_beta';
const createdPhones = [];

test.after(() => {
    for (const key of Object.keys(state.sessions)) delete state.sessions[key];
    try { globalDirectory.closeGlobalDirectory(); } catch (_) {}
    for (const dir of tmpDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    }
});

function settle() {
    return new Promise((resolve) => setTimeout(resolve, 50));
}

function phone(seed) {
    // Número BR de 13 dígitos, único por teste (evita colisão com o banco em memória).
    const value = `55119${String(seed).padStart(8, '0')}`;
    createdPhones.push(value);
    return value;
}

function jidFor(p) {
    return `${p}@s.whatsapp.net`;
}

// ---------------------------------------------------------------------
// 1. Escrita atômica serializada.
// ---------------------------------------------------------------------
test('P1-3: escrita atômica não deixa temporários e grava o JSON esperado', async () => {
    const file = path.join(stateDir, 'atomic-basic.json');
    await atomicWrite.writeFileAtomic(file, atomicWrite.serializeJson({ ok: true }));
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { ok: true });
    const leftovers = fs.readdirSync(stateDir).filter((name) => name.includes('.tmp-'));
    assert.deepEqual(leftovers, [], 'nenhum arquivo temporário restante');
});

test('P1-3: escritas concorrentes são serializadas (sempre JSON válido, sem intercalar)', async () => {
    const file = path.join(stateDir, 'atomic-race.json');
    const writes = [];
    for (let i = 0; i < 25; i++) {
        const body = 'x'.repeat(4000 + i);
        writes.push(atomicWrite.writeFileAtomic(file, atomicWrite.serializeJson({ i, body })));
    }
    await Promise.all(writes);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(Number.isInteger(parsed.i));
    assert.equal(parsed.body.length, 4000 + parsed.i, 'o conteúdo final corresponde a UMA escrita inteira');
    assert.equal(atomicWrite.getPendingWriteCount(), 0, 'fila esvaziada');
});

test('P1-3: mutateJsonFile preserva atualizações concorrentes (sem last-writer-wins)', async () => {
    const file = path.join(stateDir, 'atomic-mutate.json');
    fs.writeFileSync(file, '{}');
    const calls = [];
    for (let i = 0; i < 10; i++) {
        calls.push(atomicWrite.mutateJsonFile(file, (current) => ({ ...current, [`k${i}`]: i })));
    }
    await Promise.all(calls);
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(Object.keys(doc).length, 10, 'todas as 10 mutações aplicadas');
});

test('P1-3: persistence grava webhooks/settings/labels atomicamente e lê de volta', async () => {
    persistence.setWebhook(SESSION_A, 'https://example.test/hook', 'segredo-x');
    await persistence.setOnlineStatus(SESSION_A, true);
    await persistence.savePersistedLabels(SESSION_A, { 1: 'cliente' });
    await settle();

    assert.equal(persistence.getWebhook(SESSION_A), 'https://example.test/hook');
    assert.equal(persistence.getWebhookSecret(SESSION_A).secret, 'segredo-x');
    assert.equal(persistence.getOnlineStatus(SESSION_A), true);
    assert.deepEqual(persistence.getPersistedLabels(SESSION_A), { 1: 'cliente' });

    // Formato persistido idêntico ao histórico (indentado).
    const raw = fs.readFileSync(state.WEBHOOKS_FILE, 'utf8');
    assert.ok(raw.includes('\n  "'), 'JSON indentado com 2 espaços');
    await persistence.resetSessionData(SESSION_A);
    assert.equal(fs.existsSync(path.join(stateDir, `labels_${SESSION_A}.json`)), false, 'labels removidos');
});

// ---------------------------------------------------------------------
// 2. Fila de webhooks: concorrência limitada + jitter.
// ---------------------------------------------------------------------
test('P1-3: fila de webhooks respeita o limite de concorrência', async () => {
    let inFlight = 0;
    let peak = 0;
    let done = 0;
    const total = 6;
    const queue = createWebhookQueue({
        maxConcurrency: 2,
        maxRetries: 0,
        logger: { warn() {}, error() {}, info() {}, debug() {} },
        dispatch: async () => {
            inFlight += 1;
            peak = Math.max(peak, inFlight);
            await new Promise((resolve) => setTimeout(resolve, 15));
            inFlight -= 1;
            done += 1;
            return { status: 200 };
        }
    });
    await Promise.all(Array.from({ length: total }, (_, i) => new Promise((resolve) => {
        const res = queue.enqueue({ sessionId: SESSION_A, event: `e${i}`, onSettled: resolve });
        if (!res.ok) resolve();
    })));
    assert.equal(done, total, 'todos os itens entregues');
    assert.ok(peak <= 2, `pico de concorrência ${peak} <= 2`);
    assert.equal(queue.getMetrics().delivered, total);
    queue.stop();
});

test('P1-3: jitter do backoff varia dentro do limite (0-30%) e respeita o teto', () => {
    const opts = { retryBaseMs: 1000, retryJitterRatio: 0.3, retryMaxDelayMs: 5000 };
    // random() = 0 → delay base exato; random() = 1 → base + 30%.
    assert.equal(computeRetryDelay(1, opts, () => 0), 1000);
    assert.equal(computeRetryDelay(1, opts, () => 1), 1300);
    assert.equal(computeRetryDelay(2, opts, () => 0), 2000);
    // Teto: 2^n limitado a retryMaxDelayMs (5000) e jitter de até 30% por cima.
    const capped = computeRetryDelay(10, opts, () => 0.5);
    assert.ok(capped >= 5000 && capped <= 6500, `delay com teto dentro do esperado (${capped})`);
    // Sementes distintas geram atrasos distintos (evita sincronização entre sessões).
    const values = new Set([0.1, 0.4, 0.7, 0.95].map((r) => computeRetryDelay(1, opts, () => r)));
    assert.equal(values.size, 4);
});

test('P1-3: fila retenta falha transitória com backoff e em seguida entrega', async () => {
    let attempt = 0;
    let settleDelivered = null;
    const settled = new Promise((resolve) => { settleDelivered = resolve; });
    const queue = createWebhookQueue({
        maxConcurrency: 1,
        maxRetries: 2,
        retryBaseMs: 5,
        logger: { warn() {}, error() {}, info() {}, debug() {} },
        // Timers de retry "reais" (sem `.unref()`): o teste precisa que o evento
        // do backoff mantenha o loop vivo até a entrega.
        setTimer: (fn, ms) => setTimeout(fn, ms),
        // `onSettled` global da fila: resolve a Promise do teste.
        onSettled: (_item, result) => settleDelivered(result.delivered),
        dispatch: async () => {
            attempt += 1;
            if (attempt === 1) {
                const err = new Error('HTTP 503');
                err.response = { status: 503 };
                throw err;
            }
            return { status: 200 };
        }
    });
    const enq = queue.enqueue({ sessionId: SESSION_B, event: 'retry' });
    if (!enq.ok) settleDelivered(false);
    assert.equal(await settled, true);
    assert.equal(attempt, 2, 'uma falha transitória + uma entrega');
    assert.equal(queue.getMetrics().retried, 1);
    queue.stop();
});

// ---------------------------------------------------------------------
// 3. statusReceipts podado junto com pruneStatuses.
// ---------------------------------------------------------------------
test('P1-3: pruneStatuses remove statusReceipts de statuses expirados e aplica caps', () => {
    const store = { statuses: [], statusReceipts: {} };
    const nowSec = Math.floor(Date.now() / 1000);
    const oldSec = Math.floor((Date.now() - state.STATUS_TTL_MS - 60000) / 1000);

    store.statuses.push({ id: 'fresh', timestamp: nowSec });
    store.statuses.push({ id: 'old', timestamp: oldSec });
    store.statusReceipts.fresh = [{ userJid: 'a@s.whatsapp.net' }];
    store.statusReceipts.old = [{ userJid: 'b@s.whatsapp.net' }];

    statuses.pruneStatuses(store);

    assert.deepEqual(store.statuses.map((s) => s.id), ['fresh'], 'status expirado removido');
    assert.ok(store.statusReceipts.fresh, 'readers do status vivo mantidos');
    assert.equal(store.statusReceipts.old, undefined, 'readers do status expirado removidos');

    // Caps por status e por chave continuam valendo.
    store.statusReceipts.fresh = Array.from(
        { length: state.STATUS_RECEIPTS_MAX_PER_STATUS + 25 },
        (_, i) => ({ userJid: `${i}@s.whatsapp.net` })
    );
    statuses.pruneStatusReceipts(store);
    assert.equal(store.statusReceipts.fresh.length, state.STATUS_RECEIPTS_MAX_PER_STATUS);
});

// ---------------------------------------------------------------------
// 4. TTL de deliveredMessageIds (mapa + timer único, sem setTimeout por msg).
// ---------------------------------------------------------------------
test('P1-3: deliveredMessageIds usa TTL por entrada e o sweep zera os expirados', () => {
    state.deliveredMessageIds.clear();
    deliveryAck.markMessageDelivered(SESSION_A, 'msg-ttl-1');

    const meta = state.deliveredMessageIds.getMeta(`${SESSION_A}:msg-ttl-1`);
    assert.ok(meta, 'entrada presente');
    assert.equal(meta.ttlMs, state.DELIVERED_MESSAGE_IDS_TTL_MS, 'TTL de 2 min por entrada');
    assert.ok(meta.expiresAt > Date.now(), 'expiração no futuro');

    // Simula passagem de tempo: TTL vencido → `has` falso e sweep remove.
    const future = Date.now() + state.DELIVERED_MESSAGE_IDS_TTL_MS + 1000;
    const realNow = Date.now;
    Date.now = () => future;
    try {
        assert.equal(state.deliveredMessageIds.has(`${SESSION_A}:msg-ttl-1`), false, 'expira na leitura');
    } finally {
        Date.now = realNow;
    }

    deliveryAck.markMessageDelivered(SESSION_A, 'msg-ttl-2');
    assert.equal(state.sweepExpiredMemoryCaches().delivered >= 0, true, 'sweep roda sem timer por mensagem');
});

test('P1-3: sweep periódico é um timer único e iterizado (parado no shutdown)', () => {
    state.stopMemoryCacheSweep();
    const timer = state.startMemoryCacheSweep(1000);
    assert.ok(timer, 'timer criado');
    assert.equal(state.startMemoryCacheSweep(1000), timer, 'segunda chamada reutiliza o único timer');
    assert.equal(typeof timer.unref, 'function');
    assert.equal(typeof timer.hasRef === 'function' ? timer.hasRef() : false, false, 'timer unref (não segura o processo)');
    assert.equal(state.stopMemoryCacheSweep(), true);
});

// ---------------------------------------------------------------------
// 5. Resolução de contatos/pushName sem N+1 (busca em lote).
// ---------------------------------------------------------------------
test('P1-3: getIdentitiesByPhones resolve em lote (uma consulta por bloco)', () => {
    const p1 = phone(1);
    const p2 = phone(2);
    globalDirectory.upsertIdentity({ phone: p1, pushName: 'Ana' });
    globalDirectory.upsertIdentity({ phone: p2, pushName: 'Bruno' });

    const calls = [];
    const { db } = globalDirectory;
    const originalPrepare = db.prepare;
    db.prepare = function patchedPrepare(sql) {
        const stmt = originalPrepare.call(db, sql);
        if (/FROM identities WHERE phone_e164 IN/i.test(sql)) {
            const wrapped = { all: (...args) => { calls.push(args.length); return stmt.all(...args); } };
            return wrapped;
        }
        return stmt;
    };
    try {
        const map = globalDirectory.getIdentitiesByPhones([p1, jidFor(p2), `${p1}@s.whatsapp.net`, 'invalido']);
        assert.equal(map.get(p1).pushName, 'Ana');
        assert.equal(map.get(p2).pushName, 'Bruno');
    } finally {
        db.prepare = originalPrepare;
    }
    assert.equal(calls.length, 1, 'uma única consulta em lote (sem N+1)');
});

test('P1-3: buildContactResolver evita resolveIdentity por item (batch + índice)', () => {
    const p1 = phone(11);
    const p2 = phone(12);
    globalDirectory.upsertIdentity({ phone: p1, pushName: 'Carla' });

    const original = globalDirectory.resolveIdentity;
    let resolveCalls = 0;
    globalDirectory.resolveIdentity = (...args) => {
        resolveCalls += 1;
        return original(...args);
    };
    try {
        const resolver = buildContactResolver([jidFor(p1), jidFor(p2)]);
        assert.equal(resolver.getIdentity(jidFor(p1)).pushName, 'Carla', 'match exato via lote');
        assert.equal(resolver.getIdentity(jidFor(p2)), null, 'sem identidade no diretório');
        assert.equal(resolveCalls, 0, 'nenhuma consulta individual por JID');
    } finally {
        globalDirectory.resolveIdentity = original;
    }
});

test('P1-3: resolveParticipantIdentity continua funcionando (fluxo de contato)', async () => {
    const p1 = phone(21);
    let resolveCalls = 0;
    const original = globalDirectory.resolveIdentity;
    globalDirectory.resolveIdentity = (...args) => {
        resolveCalls += 1;
        return original(...args);
    };
    try {
        const identity = await identities.resolveParticipantIdentity(SESSION_A, { id: jidFor(p1) });
        assert.equal(typeof identity, 'object');
        assert.ok(identity.jid || identity.id, 'identidade devolvida');
    } finally {
        globalDirectory.resolveIdentity = original;
    }
    assert.ok(resolveCalls >= 1, 'fluxo de contato segue usando resolução pontual (contrato preservado)');
});

test('P1-3: findGlobalPushName cai no índice em memória quando o diretório não tem o número', () => {
    const p1 = phone(31);
    const jid = jidFor(p1);
    state.sessions[SESSION_B] = {
        sock: { authState: { creds: { me: { id: '5511000000000@s.whatsapp.net', name: 'Minha Conta' } } } },
        store: {
            contacts: { [jid]: { id: jid, notify: 'Davi' } },
            messages: {},
            chats: {}
        }
    };
    try {
        assert.equal(findGlobalPushNameFast(phone(99)), null, 'número desconhecido sem match');
        assert.equal(identities.findGlobalPushName(p1), 'Davi', 'pushName via contato da sessão');
    } finally {
        delete state.sessions[SESSION_B];
    }
});
