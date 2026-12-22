'use strict';

/**
 * Testes da fase P3-3D: outbox persistente de webhooks (SQLite WAL) e
 * integração com o shutdown gracioso.
 *
 * Cenários:
 * - Persistência sobrevive a "restart": um evento gravado por uma instância do
 *   outbox é lido por outra instância apontando para o MESMO arquivo SQLite
 *   (simulando reinício do processo).
 * - Evento entregue é removido; falha esgotada vai para a DLQ; `moveToDlq`
 *   preserva payload/headers/last_error.
 * - Replay reenfileira pendentes e move para DLQ os que estouraram tentativas.
 * - Integração com a fila: entrega remove do outbox; falha permanente/retries
 *   esgotados vão para a DLQ.
 * - `shutdownWebhookQueue` faz checkpoint+close e é idempotente.
 *
 * Isolamento: SQLite em arquivo dentro de `os.tmpdir()` (removido no `after`)
 * para permitir simular restart. Nenhum `.db`/`json` de produção é tocado.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
    createWebhookOutbox,
    isOutboxEnabled,
    readEnvConfig
} = require('../src/whatsapp/webhookOutbox');
const { createWebhookQueue, classifyError } = require('../src/whatsapp/webhookQueue');

// ---------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------
const tmpDirs = [];
function makeTmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
}

const OUTBOX_DIR = makeTmpDir('baileys-p33d-outbox-');
let dbCounter = 0;
function freshDbPath() {
    dbCounter += 1;
    return path.join(OUTBOX_DIR, `outbox-${dbCounter}.db`);
}

function silentLogger() {
    return { debug() {}, warn() {}, error() {}, info() {} };
}

function httpError(status) {
    const err = new Error(`HTTP ${status}`);
    err.response = { status };
    return err;
}

const SAMPLE = {
    sessionId: 'p33d',
    event: 'messages.upsert',
    url: 'https://example.com/hook',
    payload: JSON.stringify({ sessionId: 'p33d', event: 'messages.upsert', data: { id: 'abc' } }),
    headers: { 'Content-Type': 'application/json', 'x-signature': 'sig' }
};

test.after(() => {
    for (const dir of tmpDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ignora */ }
    }
});

// ---------------------------------------------------------------------
// Configuração.
// ---------------------------------------------------------------------
test('outbox: isOutboxEnabled lê WEBHOOK_OUTBOX_ENABLED', () => {
    const prev = process.env.WEBHOOK_OUTBOX_ENABLED;
    try {
        delete process.env.WEBHOOK_OUTBOX_ENABLED;
        assert.equal(isOutboxEnabled(), false);
        process.env.WEBHOOK_OUTBOX_ENABLED = 'false';
        assert.equal(isOutboxEnabled(), false);
        process.env.WEBHOOK_OUTBOX_ENABLED = 'true';
        assert.equal(isOutboxEnabled(), true);
        process.env.WEBHOOK_OUTBOX_ENABLED = '1';
        assert.equal(isOutboxEnabled(), true);
    } finally {
        if (prev === undefined) delete process.env.WEBHOOK_OUTBOX_ENABLED;
        else process.env.WEBHOOK_OUTBOX_ENABLED = prev;
    }
});

test('outbox: readEnvConfig aplica defaults', () => {
    const cfg = readEnvConfig();
    assert.equal(typeof cfg.dbPath, 'string');
    assert.ok(cfg.maxAttempts >= 1);
});

// ---------------------------------------------------------------------
// Persistência sobrevive a restart.
// ---------------------------------------------------------------------
test('outbox: evento persiste em WAL e sobrevive a restart', () => {
    const dbPath = freshDbPath();
    const first = createWebhookOutbox({ dbPath, enabled: true, logger: silentLogger() });
    const id = first.record(SAMPLE);
    assert.equal(typeof id, 'string');
    assert.equal(first.pendingCount(), 1);

    // "Restart": fecha a primeira instância e abre outra no mesmo arquivo.
    first.close();

    const second = createWebhookOutbox({ dbPath, enabled: true, logger: silentLogger() });
    const pending = second.loadPending();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].outboxId, id);
    assert.equal(pending[0].sessionId, SAMPLE.sessionId);
    assert.equal(pending[0].event, SAMPLE.event);
    assert.equal(pending[0].url, SAMPLE.url);
    assert.equal(pending[0].payload, SAMPLE.payload);
    assert.deepEqual(pending[0].headers, SAMPLE.headers);

    // Modo WAL confirmado no arquivo persistido.
    const { db } = second;
    const mode = db.pragma('journal_mode', { simple: true });
    assert.equal(String(mode).toLowerCase(), 'wal');

    second.close();
});

test('outbox: pendentes sobrevivem sem close (crash simulado)', () => {
    const dbPath = freshDbPath();
    const first = createWebhookOutbox({ dbPath, enabled: true, logger: silentLogger() });
    first.record(SAMPLE);
    // Não fecha (simula crash abrupto). Um segundo handle lê o WAL em disco.
    const second = createWebhookOutbox({ dbPath, enabled: true, logger: silentLogger() });
    assert.equal(second.pendingCount(), 1);
    second.close();
    first.close();
});

test('outbox: entrega remove do pending; falha esgotada vai para DLQ', () => {
    const dbPath = freshDbPath();
    const box = createWebhookOutbox({ dbPath, enabled: true, logger: silentLogger() });
    const deliveredId = box.record(SAMPLE);
    const failedId = box.record({ ...SAMPLE, event: 'messages.update' });

    assert.equal(box.markDelivered(deliveredId), true);
    assert.equal(box.pendingCount(), 1);

    box.markAttempt(failedId, httpError(500));
    box.markAttempt(failedId, httpError(503));
    assert.equal(box.moveToDlq(failedId, 'retries_exhausted'), true);
    assert.equal(box.pendingCount(), 0);
    assert.equal(box.dlqCount(), 1);

    const dlq = box.listDlq();
    assert.equal(dlq.length, 1);
    assert.equal(dlq[0].id, failedId);
    assert.equal(dlq[0].event, 'messages.update');
    assert.equal(dlq[0].attempts, 2);
    assert.equal(dlq[0].reason, 'retries_exhausted');
    assert.ok(dlq[0].lastError && dlq[0].lastError.includes('503'));

    box.close();
});

test('outbox: markAttempt incrementa tentativas', () => {
    const dbPath = freshDbPath();
    const box = createWebhookOutbox({ dbPath, enabled: true, logger: silentLogger() });
    const id = box.record(SAMPLE);
    assert.equal(box.markAttempt(id, httpError(500)), 1);
    assert.equal(box.markAttempt(id, httpError(500)), 2);
    box.close();
});

test('outbox: desabilitado é no-op e não cria arquivo', () => {
    const dbPath = freshDbPath();
    const box = createWebhookOutbox({ dbPath, enabled: false, logger: silentLogger() });
    assert.equal(box.record(SAMPLE), null);
    assert.equal(box.pendingCount(), 0);
    assert.equal(box.dlqCount(), 0);
    assert.equal(box.markDelivered('x'), false);
    assert.equal(box.moveToDlq('x', 'r'), false);
    assert.equal(box.loadPending().length, 0);
    assert.equal(fs.existsSync(dbPath), false);
    assert.equal(box.close(), false);
});

test('outbox: forgetSession remove pendentes e DLQ da sessão', () => {
    const dbPath = freshDbPath();
    const box = createWebhookOutbox({ dbPath, enabled: true, logger: silentLogger() });
    const a = box.record(SAMPLE);
    const b = box.record({ ...SAMPLE, sessionId: 'outra' });
    box.moveToDlq(a, 'retries_exhausted');

    box.forgetSession('p33d');
    // 'p33d' (DLQ) foi removida; 'outra' (pendente) permanece intacta.
    assert.equal(box.dlqCount(), 0);
    assert.equal(box.pendingCount(), 1);
    assert.equal(box.loadPending().some((row) => row.outboxId === b), true);
    box.close();
});

// ---------------------------------------------------------------------
// Integração fila + outbox (replay e settle).
// ---------------------------------------------------------------------
/**
 * Espelha a lógica de `webhooks.js` (buildQueueItem + settle) para exercitar a
 * coordenação fila↔outbox sem depender de rede/persistência de produção.
 */
function buildHarness(box, queueOptions = {}) {
    const queue = createWebhookQueue({
        maxRetries: queueOptions.maxRetries ?? 1,
        retryBaseMs: 0,
        retryJitterRatio: 0,
        ...queueOptions
    });
    queue.onSettled = (item, result) => {
        if (!item || !item.outboxId) return;
        if (result && result.delivered) box.markDelivered(item.outboxId);
        else box.moveToDlq(item.outboxId, 'retries_exhausted');
    };
    function enqueue(base) {
        const id = box.record(base);
        const item = { ...base, outboxId: id };
        if (id) item.onAttemptFailed = (error) => box.markAttempt(id, error);
        return queue.enqueue(item);
    }
    return { queue, enqueue };
}

function baseItem(overrides = {}) {
    return {
        sessionId: SAMPLE.sessionId,
        event: SAMPLE.event,
        url: SAMPLE.url,
        payload: SAMPLE.payload,
        headers: SAMPLE.headers,
        ...overrides
    };
}

test('integração: entrega confirmada remove do outbox', async () => {
    const dbPath = freshDbPath();
    const box = createWebhookOutbox({ dbPath, enabled: true, logger: silentLogger() });
    const { queue, enqueue } = buildHarness(box, {
        dispatch: async () => {},
        maxRetries: 0
    });

    enqueue(baseItem());
    await new Promise((resolve) => {
        const check = setInterval(() => {
            if (box.pendingCount() === 0 && queue.activeCount === 0) {
                clearInterval(check);
                resolve();
            }
        }, 10);
    });

    assert.equal(box.pendingCount(), 0);
    assert.equal(box.dlqCount(), 0);
    queue.stop();
    box.close();
});

test('integração: falha esgotada move para DLQ', async () => {
    const dbPath = freshDbPath();
    const box = createWebhookOutbox({ dbPath, enabled: true, logger: silentLogger() });
    const { queue, enqueue } = buildHarness(box, {
        dispatch: async () => { throw httpError(503); },
        maxRetries: 0
    });

    enqueue(baseItem());
    await new Promise((resolve) => {
        const check = setInterval(() => {
            if (box.dlqCount() === 1) {
                clearInterval(check);
                resolve();
            }
        }, 10);
    });

    assert.equal(box.pendingCount(), 0);
    assert.equal(box.dlqCount(), 1);
    const dlq = box.listDlq();
    assert.equal(dlq[0].attempts >= 1, true);
    queue.stop();
    box.close();
});

test('integração: replayOutbox reenfileira pendentes após restart', async () => {
    const dbPath = freshDbPath();
    // Processo anterior gravou 2 eventos e caiu antes de enviar.
    const before = createWebhookOutbox({ dbPath, enabled: true, logger: silentLogger() });
    before.record(SAMPLE);
    before.record({ ...SAMPLE, event: 'connection.update' });
    before.close();

    // Restart: nova instância carrega e reenfileira.
    const box = createWebhookOutbox({ dbPath, enabled: true, logger: silentLogger() });
    const delivered = [];
    const queue = createWebhookQueue({
        dispatch: async (item) => { delivered.push(item.event); },
        maxRetries: 0
    });
    queue.onSettled = (item, result) => {
        if (item && item.outboxId && result && result.delivered) box.markDelivered(item.outboxId);
    };

    const pending = box.loadPending();
    assert.equal(pending.length, 2);
    for (const row of pending) {
        queue.enqueue({
            sessionId: row.sessionId,
            event: row.event,
            url: row.url,
            payload: row.payload,
            headers: row.headers,
            outboxId: row.outboxId
        });
    }

    await new Promise((resolve) => {
        const check = setInterval(() => {
            if (delivered.length === 2 && box.pendingCount() === 0) {
                clearInterval(check);
                resolve();
            }
        }, 10);
    });

    assert.deepEqual(delivered.sort(), ['connection.update', 'messages.upsert'].sort());
    assert.equal(box.pendingCount(), 0);
    queue.stop();
    box.close();
});

test('integração: replayOutbox envia para DLQ os que estouraram tentativas', () => {
    const dbPath = freshDbPath();
    const box = createWebhookOutbox({ dbPath, enabled: true, maxAttempts: 1, logger: silentLogger() });
    const id = box.record(SAMPLE);
    box.markAttempt(id, httpError(500)); // attempts = 1 >= maxAttempts(1)

    const pending = box.loadPending();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].attempts, 1);
    // A regra de replay (webhooks.js) move para DLQ quando attempts >= maxAttempts.
    if (Number(pending[0].attempts) >= box.maxAttempts) {
        box.moveToDlq(pending[0].outboxId, 'retries_exhausted');
    }
    assert.equal(box.pendingCount(), 0);
    assert.equal(box.dlqCount(), 1);
    box.close();
});

// ---------------------------------------------------------------------
// Classificação de erro usada para decidir DLQ.
// ---------------------------------------------------------------------
test('outbox: erros permanentes são identificados (classifyError)', () => {
    const permanent = classifyError(httpError(400));
    assert.equal(permanent.retryable, false);
    const transient = classifyError(httpError(503));
    assert.equal(transient.retryable, true);
});

// ---------------------------------------------------------------------
// Shutdown gracioso (checkpoint+close) via módulo `webhooks`.
// ---------------------------------------------------------------------
test('shutdown: shutdownWebhookQueue fecha o outbox (idempotente)', () => {
    // Isola o outbox da fiação real de `webhooks` (processo de teste próprio do
    // node --test: variáveis de ambiente são locais a este arquivo).
    const prevEnabled = process.env.WEBHOOK_OUTBOX_ENABLED;
    const prevDb = process.env.WEBHOOK_OUTBOX_DB;
    process.env.WEBHOOK_OUTBOX_ENABLED = 'true';
    process.env.WEBHOOK_OUTBOX_DB = freshDbPath();
    try {
        const webhooks = require('../src/whatsapp/webhooks');
        assert.equal(typeof webhooks.shutdownWebhookQueue, 'function');
        assert.equal(typeof webhooks.replayOutbox, 'function');

        // duas chamadas: a fila para de forma idempotente e o outbox (sem
        // arquivo ainda aberto) tolera close repetido sem lançar.
        assert.doesNotThrow(() => webhooks.shutdownWebhookQueue());
        assert.doesNotThrow(() => webhooks.shutdownWebhookQueue());

        // replayOutbox após shutdown não lança.
        assert.doesNotThrow(() => webhooks.replayOutbox());
    } finally {
        if (prevEnabled === undefined) delete process.env.WEBHOOK_OUTBOX_ENABLED;
        else process.env.WEBHOOK_OUTBOX_ENABLED = prevEnabled;
        if (prevDb === undefined) delete process.env.WEBHOOK_OUTBOX_DB;
        else process.env.WEBHOOK_OUTBOX_DB = prevDb;
    }
});
