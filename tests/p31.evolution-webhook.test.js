'use strict';

/**
 * Testes da fase P3-1A (hotfix Q-1 do `POST /webhook/set/:instance` Evolution).
 *
 * Garantias:
 * - URL pública (DNS mockado) → HTTP 200 `{ status:'SUCCESS' }` com a URL ecoada
 *   e persistida em `webhooks.json` (isolado).
 * - URL de metadata de cloud (`169.254.169.254`) → HTTP 400 `{ status:'ERROR' }`,
 *   inclusive quando o IP está em `WEBHOOK_ALLOWED_HOSTS` ou via DNS.
 * - URL em loopback sem allowlist → HTTP 400 `{ status:'ERROR' }`.
 * - Em nenhum caso de bloqueio o destino é persistido; a URL aceita é gravada.
 *
 * Isolamento: `better-sqlite3` interceptado para memória, `UPLOADS_DIR` e os
 * JSONs de persistência (webhooks/settings) redirecionados para `os.tmpdir()`.
 * Nenhum dado real de produção é tocado.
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
    id: sqliteEntry, filename: sqliteEntry, loaded: true, exports: InMemoryDatabase
};

const tmpDirs = [];
function makeTmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
}

const UPLOADS_DIR = makeTmpDir('baileys-p31a-uploads-');
process.env.UPLOADS_DIR = UPLOADS_DIR;

// Persistência isolada em tmp: leitura E escrita (ver `helpers/persistenceIsolation`).
const persistenceIsolation = require('./helpers/persistenceIsolation');

const persistence = require('../src/whatsapp/persistence');
const { sessions } = require('../src/whatsapp/state');

const express = require('express');
const evolutionRoutes = require('../src/evolutionRoutes');
const { isValidSessionId } = require('../src/utils/sessionId');

const INSTANCE = 'p31ahook';

function addHook() {
    persistenceIsolation.reset();
    persistence.setWebhook(INSTANCE, 'https://example.com/webhook');
}

test.before(() => {
    sessions[INSTANCE] = { connectionStatus: 'connected', sock: null };
});

test.after(() => {
    persistenceIsolation.cleanup();
    delete sessions[INSTANCE];
    for (const dir of tmpDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { }
    }
});

let server;
let baseUrl;

test.before(async () => {
    // Estado limpo: o handler persiste o webhook que ele mesmo valida.
    persistenceIsolation.reset();
    const app = express();
    app.use(express.json());
    app.use(evolutionRoutes);
    app.use('/api', evolutionRoutes);
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
    if (server) await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
});

function setWebhook(instance, url) {
    if (!isValidSessionId(instance)) throw new Error('instance inválida no teste');
    return fetch(`${baseUrl}/webhook/set/${instance}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ webhook: { enabled: true, url } })
    });
}

/** Entrada da instância no `webhooks.json` isolado (ou `null`). */
function entradaPersistida() {
    return persistence.getWebhooks()[INSTANCE] ?? null;
}

function withDnsMock(records, fn) {
    const dns = require('dns');
    const originalLookup = dns.promises.lookup;
    dns.promises.lookup = async () => records;
    return Promise.resolve()
        .then(fn)
        .finally(() => { dns.promises.lookup = originalLookup; });
}

function withAllowlist(value, fn) {
    const previous = process.env.WEBHOOK_ALLOWED_HOSTS;
    if (value === undefined) delete process.env.WEBHOOK_ALLOWED_HOSTS;
    else process.env.WEBHOOK_ALLOWED_HOSTS = value;
    return Promise.resolve()
        .then(fn)
        .finally(() => {
            if (previous === undefined) delete process.env.WEBHOOK_ALLOWED_HOSTS;
            else process.env.WEBHOOK_ALLOWED_HOSTS = previous;
        });
}

test('webhook/set (Evolution): URL pública válida responde 200 e persiste (antes: 400)', async () => {
    await withAllowlist(undefined, () => withDnsMock([{ address: '8.8.8.8', family: 4 }], async () => {
        const res = await setWebhook(INSTANCE, 'https://example.com/webhook');
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.status, 'SUCCESS');
        assert.equal(body.webhook.enabled, true);
        assert.equal(body.webhook.url, 'https://example.com/webhook');
    }));
    assert.equal(entradaPersistida(), 'https://example.com/webhook');
});

test('webhook/set (Evolution): URL de metadata responde 400 mesmo na allowlist', async () => {
    addHook();
    await withAllowlist('169.254.169.254,metadata.google.internal', async () => {
        const res = await setWebhook(INSTANCE, 'http://169.254.169.254/latest/meta-data/');
        assert.equal(res.status, 400);
        const body = await res.json();
        assert.equal(body.status, 'ERROR');
        assert.equal(typeof body.message, 'string');
        // metadata é bloqueada antes de qualquer escrita: o webhook anterior fica intacto
        assert.equal(entradaPersistida(), 'https://example.com/webhook');
    });

    // Host resolvido via DNS para metadata também é bloqueado.
    await withAllowlist(undefined, () => withDnsMock([{ address: '169.254.169.254', family: 4 }], async () => {
        const res = await setWebhook(INSTANCE, 'http://metadata.example.com/x');
        assert.equal(res.status, 400);
        const body = await res.json();
        assert.equal(body.status, 'ERROR');
        assert.equal(entradaPersistida(), 'https://example.com/webhook');
    }));
});

test('webhook/set (Evolution): loopback sem allowlist responde 400 e não sobrescreve', async () => {
    await withAllowlist(undefined, async () => {
        const res = await setWebhook(INSTANCE, 'http://127.0.0.1:8000/hook');
        assert.equal(res.status, 400);
        const body = await res.json();
        assert.equal(body.status, 'ERROR');
        assert.equal(entradaPersistida(), 'https://example.com/webhook');
    });
});
