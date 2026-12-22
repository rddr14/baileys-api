'use strict';

/**
 * Testes da fase P1-2: fila de webhooks em memória, concorrência, retry com
 * backoff + jitter, timeout por tentativa, limite de fila e métricas.
 *
 * Isolamento total: usa somente servidores HTTP efêmeros (`http.createServer`
 * na porta 0) e instâncias de fila criadas em memória. NÃO toca em
 * `webhooks.json`, `global_directory.db` nem qualquer arquivo de produção.
 * (A integração com `sendWebhook`/SSRF usa `persistence` já interceptado, mas
 * todos os caminhos de sucesso/falha são simulados por dispatcher injetado.)
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const {
    createWebhookQueue,
    computeRetryDelay,
    classifyError,
    readEnvConfig
} = require('../src/whatsapp/webhookQueue');

// ---------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------
function httpError(status) {
    const err = new Error(`HTTP ${status}`);
    err.response = { status };
    return err;
}

function networkError(code = 'ECONNREFUSED') {
    const err = new Error(`connect ${code}`);
    err.code = code;
    return err;
}

function ssrfError() {
    const err = new Error('Destino bloqueado (loopback).');
    err.code = 'SSRF_BLOCKED_IP';
    return err;
}

function silentLogger() {
    return { warn() {}, error() {}, log() {} };
}

/**
 * Dispatcher sequencial determinístico (respostas por ordem de chamada).
 * Kept for reference in P1-2 scenarios; não usado no momento.
 */
function _sequenceDispatcher(responses) {
    let i = 0;
    const calls = [];
    const dispatch = async (_item) => {
        const step = responses[Math.min(i, responses.length - 1)];
        i += 1;
        calls.push(step);
        const kind = typeof step === 'function' ? step() : step;
        if (kind instanceof Error) throw kind;
        if (kind && kind.error) throw kind.error;
        return { status: 200 };
    };
    return { dispatch, calls };
}

// Servidor HTTP efêmero controlável: `handler(req, res, seq)`.
async function startServer(handler) {
    let seq = 0;
    let inFlight = 0;
    let peak = 0;
    const server = http.createServer((req, res) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        const done = () => { inFlight -= 1; };
        res.on('finish', done);
        res.on('close', done);
        const n = seq++;
        // drena o corpo para liberar a conexão
        req.on('data', () => {});
        req.on('end', () => handler(req, res, n));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    return {
        port,
        url: `http://127.0.0.1:${port}`,
        get peak() { return peak; },
        get seq() { return seq; },
        close: () => new Promise((resolve) => server.close(resolve))
    };
}

// Dispatcher real via fetch (com AbortSignal) para testar timeout/concorrência.
function fetchDispatcher(item, signal) {
    return fetch(item.url, {
        method: 'POST',
        headers: item.headers || { 'Content-Type': 'application/json' },
        body: item.payload,
        signal
    }).then((res) => {
        if (!res.ok) {
            const error = new Error(`HTTP ${res.status}`);
            error.response = { status: res.status };
            throw error;
        }
        return res;
    });
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

// Mantém o event loop vivo durante testes que usam a fila: em produção os timers
// de retry usam `.unref()` (não seguram o processo), então nos testes usamos
// timers ref'd via `setTimer` injetado para que o processo não saia no meio.
function testSetTimer(fn, ms) {
    return setTimeout(fn, ms);
}

async function waitFor(predicate, { timeout = 2000, interval = 10 } = {}) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        if (predicate()) return true;
        await tick(interval);
    }
    throw new Error('waitFor: condição não satisfeita dentro do timeout');
}

// ---------------------------------------------------------------------
// 0. Utilidades puras: backoff+jitter e classificação.
// ---------------------------------------------------------------------
test('P1-2: computeRetryDelay aplica exponencial + jitter 0-30% com teto', () => {
    const opts = { retryBaseMs: 1000, retryJitterRatio: 0.3, retryMaxDelayMs: 30000 };

    // random=0 => sem jitter, exponencial puro.
    assert.equal(computeRetryDelay(1, opts, () => 0), 1000);
    assert.equal(computeRetryDelay(2, opts, () => 0), 2000);
    assert.equal(computeRetryDelay(3, opts, () => 0), 4000);

    // jitter máximo (+30%).
    assert.equal(computeRetryDelay(1, opts, () => 1), 1300);
    assert.equal(computeRetryDelay(2, opts, () => 1), 2600);

    // Teto: 1000 * 2^10 = >1M, capado em 30000 (+jitter até 30%).
    assert.equal(computeRetryDelay(11, opts, () => 0), 30000);
    assert.equal(computeRetryDelay(11, opts, () => 1), 39000);

    // Jitter sempre dentro de [base, base*1.3] para valores abaixo do teto.
    for (let attempt = 1; attempt <= 4; attempt++) {
        const base = 1000 * 2 ** (attempt - 1);
        for (let r = 0; r < 1; r += 0.2) {
            const d = computeRetryDelay(attempt, opts, () => r);
            assert.ok(d >= base && d <= Math.round(base * 1.3), `attempt ${attempt} r=${r} d=${d}`);
        }
    }
});

test('P1-2: classifyError retry só para transitórios; SSRF e 4xx são permanentes', () => {
    assert.equal(classifyError(httpError(500)).retryable, true);
    assert.equal(classifyError(httpError(503)).retryable, true);
    assert.equal(classifyError(httpError(408)).retryable, true);
    assert.equal(classifyError(httpError(429)).retryable, true);
    assert.equal(classifyError(networkError('ECONNREFUSED')).retryable, true);
    assert.equal(classifyError(networkError('ETIMEDOUT')).retryable, true);
    const abort = new Error('aborted');
    abort.name = 'AbortError';
    assert.equal(classifyError(abort).retryable, true);

    assert.equal(classifyError(httpError(400)).retryable, false);
    assert.equal(classifyError(httpError(404)).retryable, false);
    assert.equal(classifyError(ssrfError()).retryable, false);
    assert.equal(classifyError(ssrfError()).kind, 'ssrf');
});

test('P1-2: readEnvConfig lê variáveis com defaults seguros', () => {
    const keys = ['WEBHOOK_MAX_CONCURRENCY', 'WEBHOOK_MAX_QUEUE_SIZE', 'WEBHOOK_TIMEOUT_MS', 'WEBHOOK_MAX_RETRIES', 'WEBHOOK_RETRY_BASE_MS'];
    const saved = {};
    for (const k of keys) { saved[k] = process.env[k]; delete process.env[k]; }
    try {
        const defaults = readEnvConfig();
        assert.equal(defaults.maxConcurrency, 8);
        assert.equal(defaults.maxQueueSize, 500);
        assert.equal(defaults.timeoutMs, 10000);
        assert.equal(defaults.maxRetries, 3);
        assert.equal(defaults.retryBaseMs, 1000);

        process.env.WEBHOOK_MAX_CONCURRENCY = '2';
        process.env.WEBHOOK_MAX_QUEUE_SIZE = '1';
        process.env.WEBHOOK_MAX_RETRIES = '0';
        const custom = readEnvConfig();
        assert.equal(custom.maxConcurrency, 2);
        assert.equal(custom.maxQueueSize, 1);
        assert.equal(custom.maxRetries, 0);
    } finally {
        for (const k of keys) {
            if (saved[k] === undefined) delete process.env[k];
            else process.env[k] = saved[k];
        }
    }
});

// ---------------------------------------------------------------------
// 1. Limite de concorrência.
// ---------------------------------------------------------------------
test('P1-2: concorrência nunca excede maxConcurrency (2) em N tarefas simultâneas', async () => {
    let inFlight = 0;
    let peak = 0;
    const dispatch = async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await tick(20);
        inFlight -= 1;
        return { status: 200 };
    };
    const queue = createWebhookQueue({ dispatch, maxConcurrency: 2, retryBaseMs: 1, logger: silentLogger(), setTimer: testSetTimer, clearTimer: clearTimeout });
    queue.reset();

    const N = 10;
    const settled = [];
    for (let i = 0; i < N; i++) {
        settled.push(new Promise((resolve) => {
            queue.enqueue({ sessionId: 's1', event: 'e', url: 'http://x', payload: '{}', headers: {}, onSettled: resolve });
        }));
    }
    await Promise.all(settled);

    assert.equal(peak, 2, `pico em voo deve ser exatamente 2 (foi ${peak})`);
    const m = queue.getMetrics();
    assert.equal(m.delivered, N);
    assert.equal(m.active, 0);
    assert.equal(m.queued, 0);
});

// ---------------------------------------------------------------------
// 2. Backoff + jitter em erro transitório (500 -> 500 -> 200).
// ---------------------------------------------------------------------
test('P1-2: backoff+jitter retenta 500->500->200 e entrega (retried=2, delivered=1)', async () => {
    const delays = [];
    let finished = 0;
    // Dispatcher determinístico: 500, 500, 200.
    let attempt = 0;
    const dispatch = async () => {
        attempt += 1;
        if (attempt <= 2) throw httpError(500);
        return { status: 200 };
    };

    // setTimer captura os delays de retry (e executa imediatamente, sem esperar).
    let _retryTimers = [];
    const queue = createWebhookQueue({
        dispatch,
        maxRetries: 3,
        retryBaseMs: 100,
        retryJitterRatio: 0.3,
        random: () => 0,
        logger: silentLogger(),
        timeoutMs: 10000,
        setTimer: (fn, ms) => {
            // Timeout da tentativa (10000ms): só agenda. Retry: capturado e executado já.
            const isRetry = ms !== 10000;
            if (isRetry) delays.push(ms);
            return setTimeout(fn, isRetry ? 0 : ms);
        },
        clearTimer: (h) => clearTimeout(h)
    });
    queue.reset();

    await new Promise((resolve) => {
        queue.enqueue({ sessionId: 's1', event: 'e', url: 'http://x', payload: '{}', headers: {}, onSettled: (r) => { finished = r; resolve(); } });
    });

    assert.equal(finished.delivered, true, 'entrega final após 2 retentativas');
    assert.equal(attempt, 3, '3 tentativas totais (1 inicial + 2 retries)');
    // random=0 => jitter 0 => 100, 200 (exponencial).
    assert.deepEqual(delays, [100, 200], 'backoff exponencial entre tentativas');

    const m = queue.getMetrics('s1');
    assert.equal(m.session.enqueued, 1);
    assert.equal(m.session.retried, 2);
    assert.equal(m.session.delivered, 1);
    assert.equal(m.session.failed, 0);
    assert.equal(m.global.delivered, 1);
    assert.equal(m.global.retried, 2);
});

// ---------------------------------------------------------------------
// 3. Sem retry em erro permanente / SSRF.
// ---------------------------------------------------------------------
test('P1-2: erro permanente (400/404) não gera retry', async () => {
    for (const status of [400, 404]) {
        let attempts = 0;
        const dispatch = async () => { attempts += 1; throw httpError(status); };
        const queue = createWebhookQueue({ dispatch, maxRetries: 3, retryBaseMs: 1, logger: silentLogger(), setTimer: testSetTimer, clearTimer: clearTimeout });
        queue.reset();
        await new Promise((resolve) => {
            queue.enqueue({ sessionId: 's1', event: 'e', url: 'http://x', payload: '{}', headers: {}, onSettled: resolve });
        });
        assert.equal(attempts, 1, `HTTP ${status}: exatamente 1 tentativa`);
        const m = queue.getMetrics('s1');
        assert.equal(m.session.retried, 0);
        assert.equal(m.session.failed, 1);
        assert.equal(m.global.failed, 1);
    }
});

test('P1-2: bloqueio SSRF não gera retry', async () => {
    let attempts = 0;
    const dispatch = async () => { attempts += 1; throw ssrfError(); };
    const queue = createWebhookQueue({ dispatch, maxRetries: 3, retryBaseMs: 1, logger: silentLogger(), setTimer: testSetTimer, clearTimer: clearTimeout });
    queue.reset();
    await new Promise((resolve) => {
        queue.enqueue({ sessionId: 's1', event: 'e', url: 'http://127.0.0.1/blocked', payload: '{}', headers: {}, onSettled: resolve });
    });
    assert.equal(attempts, 1, 'bloqueio SSRF: sem retry');
    const m = queue.getMetrics('s1');
    assert.equal(m.session.retried, 0);
    assert.equal(m.session.failed, 1);
});

// ---------------------------------------------------------------------
// 4. Timeout por tentativa (AbortError) contabilizado e retentado até o limite.
// ---------------------------------------------------------------------
test('P1-2: timeout por tentativa é retentado até o limite e aborta o fetch', async () => {
    // Servidor que nunca responde (mantém a requisição pendurada).
    const server = await startServer((_req, _res) => { /* nunca responde */ });
    const queue = createWebhookQueue({
        dispatch: fetchDispatcher,
        timeoutMs: 40,
        maxRetries: 2,
        retryBaseMs: 1,
        retryJitterRatio: 0,
        logger: silentLogger()
    });
    queue.reset();

    const t0 = Date.now();
    await new Promise((resolve) => {
        queue.enqueue({ sessionId: 's1', event: 'e', url: server.url, payload: '{}', headers: { 'Content-Type': 'application/json' }, onSettled: resolve });
    });
    const elapsed = Date.now() - t0;

    const m = queue.getMetrics('s1');
    // 1 tentativa inicial + 2 retries = 3 timeouts de ~40ms cada.
    assert.equal(m.session.retried, 2, 'duas retentativas contabilizadas');
    assert.equal(m.session.failed, 1, 'falha definitiva após esgotar retries');
    assert.equal(m.global.failed, 1);
    assert.match(String(m.session.lastError), /timeout|abort/i, 'lastError indica timeout/abort');
    assert.ok(elapsed >= 100, `deve gastar ~3 timeouts (elapsed=${elapsed}ms)`);

    await server.close();
});

// ---------------------------------------------------------------------
// 5. Limite máximo da fila (dropped) sem crash.
// ---------------------------------------------------------------------
test('P1-2: excedente da fila é descartado e contabilizado em dropped', async () => {
    // Bloqueia o envio para manter a fila cheia.
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const dispatch = async () => { await gate; return { status: 200 }; };
    const queue = createWebhookQueue({
        dispatch,
        maxConcurrency: 1,
        maxQueueSize: 2,
        retryBaseMs: 1,
        logger: silentLogger(),
        setTimer: testSetTimer,
        clearTimer: clearTimeout
    });
    queue.reset();

    // 1 em voo + 2 na fila + 2 excedentes -> 2 descartados.
    const results = [];
    for (let i = 0; i < 5; i++) {
        results.push(queue.enqueue({ sessionId: 's1', event: `e${i}`, url: 'http://x', payload: '{}', headers: {} }));
    }
    assert.equal(results.filter((r) => r.ok).length, 3, '1 em voo + 2 na fila aceitos');
    assert.equal(results.filter((r) => r.dropped).length, 2, '2 excedentes descartados');

    let m = queue.getMetrics('s1');
    assert.equal(m.session.dropped, 2);
    assert.equal(m.global.dropped, 2);
    assert.equal(m.session.queued, 2, 'fila limitada a maxQueueSize');
    assert.equal(m.session.active, 1);

    // Libera para drenar (sem crash).
    release();
    await tick(10);
    m = queue.getMetrics('s1');
    assert.equal(m.session.delivered, 3);
    assert.equal(m.session.queued, 0);
    assert.equal(m.session.active, 0);
});

// ---------------------------------------------------------------------
// 6. stop() no shutdown cancela retries pendentes sem deixar timers pendurados.
// ---------------------------------------------------------------------
test('P1-2: stop() cancela retries pendentes e não despacha após o shutdown', async () => {
    let attempts = 0;
    const dispatch = async () => { attempts += 1; throw httpError(503); };
    const queue = createWebhookQueue({ dispatch, maxRetries: 5, retryBaseMs: 5000, logger: silentLogger(), setTimer: testSetTimer, clearTimer: clearTimeout });
    queue.reset();

    queue.enqueue({ sessionId: 's1', event: 'e', url: 'http://x', payload: '{}', headers: {} });
    await waitFor(() => queue.pendingTimers >= 1, { timeout: 500 });
    const timersBefore = queue.pendingTimers;
    assert.ok(timersBefore >= 1, 'timer de retry pendente antes do stop');
    const attemptsBefore = attempts;

    const result = queue.stop();
    assert.equal(result.stopped, true);
    assert.equal(queue.stopped, true);
    assert.equal(queue.pendingTimers, 0, 'nenhum timer pendurado após stop');

    // Enfileirar após stop é descartado (sem crash).
    const res = queue.enqueue({ sessionId: 's1', event: 'late', url: 'http://x', payload: '{}', headers: {} });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'stopped');

    // Nenhum retry adicional após stop.
    await tick(50);
    assert.equal(attempts, attemptsBefore, 'nenhuma nova tentativa após stop');

    // stop é idempotente.
    assert.equal(queue.stop().stopped, true);
});

// ---------------------------------------------------------------------
// 7. Métricas globais e por sessão coerentes + forgetSession.
// ---------------------------------------------------------------------
test('P1-2: getMetrics retorna contadores globais e por sessão coerentes', async () => {
    // sA: sucesso direto; sB: falha permanente (400).
    const dispatch = async (item) => {
        if (item.sessionId === 'sB') throw httpError(400);
        return { status: 200 };
    };
    const queue = createWebhookQueue({ dispatch, retryBaseMs: 1, logger: silentLogger(), setTimer: testSetTimer, clearTimer: clearTimeout });
    queue.reset();

    await Promise.all([
        new Promise((r) => queue.enqueue({ sessionId: 'sA', event: 'a1', url: 'http://x', payload: '{}', headers: {}, onSettled: r })),
        new Promise((r) => queue.enqueue({ sessionId: 'sA', event: 'a2', url: 'http://x', payload: '{}', headers: {}, onSettled: r })),
        new Promise((r) => queue.enqueue({ sessionId: 'sB', event: 'b1', url: 'http://x', payload: '{}', headers: {}, onSettled: r }))
    ]);

    const all = queue.getMetrics();
    assert.equal(all.enqueued, 3);
    assert.equal(all.delivered, 2);
    assert.equal(all.failed, 1);
    assert.equal(all.retried, 0);
    assert.equal(all.dropped, 0);
    assert.equal(all.active, 0);
    assert.equal(all.queued, 0);
    assert.ok(all.lastDeliveryAt !== null);
    assert.ok(all.lastErrorAt !== null);
    assert.equal(all.lastError, 'HTTP 400');
    assert.ok(Number.isFinite(all.lastLatencyMs));

    assert.equal(all.sessions.sA.enqueued, 2);
    assert.equal(all.sessions.sA.delivered, 2);
    assert.equal(all.sessions.sA.failed, 0);
    assert.equal(all.sessions.sB.enqueued, 1);
    assert.equal(all.sessions.sB.failed, 1);

    const sA = queue.getMetrics('sA');
    assert.equal(sA.session.delivered, 2);
    assert.equal(sA.global.delivered, 2);

    // forgot: métricas da sessão removidas.
    assert.equal(queue.forgetSession('sB'), true);
    const afterForget = queue.getMetrics();
    assert.equal(afterForget.sessions.sB, undefined);
    assert.ok(afterForget.sessions.sA, 'outras sessões preservadas');
});

// ---------------------------------------------------------------------
// 8. Integração: dispatcher real via fetch, concorrência observada no servidor.
// ---------------------------------------------------------------------
test('P1-2: integração com servidor HTTP efêmero respeita concorrência observada', async () => {
    const server = await startServer((_req, res) => {
        setTimeout(() => { res.writeHead(200); res.end('ok'); }, 15);
    });
    const queue = createWebhookQueue({
        dispatch: fetchDispatcher,
        maxConcurrency: 2,
        maxRetries: 0,
        retryBaseMs: 1,
        logger: silentLogger()
    });
    queue.reset();

    const N = 6;
    await Promise.all(Array.from({ length: N }, () => new Promise((resolve) => {
        queue.enqueue({ sessionId: 'srv', event: 'e', url: server.url, payload: '{"a":1}', headers: { 'Content-Type': 'application/json' }, onSettled: resolve });
    })));

    assert.ok(server.peak <= 2, `concorrência no servidor deve ser <= 2 (pico ${server.peak})`);
    assert.equal(server.seq, N, 'todas as requisições chegaram');
    const m = queue.getMetrics('srv');
    assert.equal(m.session.delivered, N);
    assert.equal(m.global.delivered, N);

    await server.close();
});
