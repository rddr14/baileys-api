'use strict';

/**
 * Testes da fase P3-2C — readiness (`GET /ready`).
 *
 * Isolamento total:
 * - `better-sqlite3` interceptado para banco em memória (não toca em
 *   `global_directory.db` real).
 * - `UPLOADS_DIR` aponta para diretório temporário (`os.tmpdir()`).
 * - App Express efêmero na porta 0; cobre `/ready` 200 e 503 (shutdown,
 *   uploads indisponível, SQLite indisponível).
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

const UPLOADS_DIR = makeTmpDir('baileys-p32c-uploads-');
process.env.UPLOADS_DIR = UPLOADS_DIR;
process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.LOG_LEVEL = 'silent';

const { createApp } = require('../src/app');
const { buildReadinessBody } = require('../src/routes/health');
const globalDirectory = require('../src/globalDirectory');
const lifecycle = require('../src/whatsapp/lifecycle');

let server;
let baseUrl;

test.before(async () => {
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
    for (const dir of tmpDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    }
});

async function getReady() {
    const res = await fetch(`${baseUrl}/ready`);
    const body = await res.json();
    return { res, body };
}

// ---------------------------------------------------------------------
// 1. buildReadinessBody (unidade).
// ---------------------------------------------------------------------
test('P3-2C: buildReadinessBody ready quando tudo ok', () => {
    const body = buildReadinessBody({
        isShuttingDown: false,
        uploadsDir: UPLOADS_DIR,
        checkSqlite: () => true,
        now: Date.UTC(2026, 0, 1)
    });
    assert.equal(body.success, true);
    assert.equal(body.status, 'ready');
    assert.equal(body.checks.shutdown.ok, true);
    assert.equal(body.checks.uploads.ok, true);
    assert.equal(body.checks.sqlite.ok, true);
    assert.equal(body.timestamp, new Date(Date.UTC(2026, 0, 1)).toISOString());
});

test('P3-2C: buildReadinessBody not_ready during shutdown', () => {
    const body = buildReadinessBody({
        isShuttingDown: true,
        uploadsDir: UPLOADS_DIR,
        checkSqlite: () => true
    });
    assert.equal(body.success, false);
    assert.equal(body.status, 'not_ready');
    assert.equal(body.checks.shutdown.ok, false);
    // Em desligamento não sonda dependências.
    assert.equal(body.checks.uploads.ok, false);
    assert.equal(body.checks.sqlite.ok, false);
});

test('P3-2C: buildReadinessBody not_ready quando uploads indisponível', () => {
    const body = buildReadinessBody({
        isShuttingDown: false,
        uploadsDir: path.join(UPLOADS_DIR, 'nao-existe'),
        checkSqlite: () => true
    });
    assert.equal(body.success, false);
    assert.equal(body.checks.uploads.ok, false);
    assert.equal(body.checks.sqlite.ok, true);
});

test('P3-2C: buildReadinessBody not_ready quando SQLite falha', () => {
    const body = buildReadinessBody({
        isShuttingDown: false,
        uploadsDir: UPLOADS_DIR,
        checkSqlite: () => { throw new Error('db fechado'); }
    });
    assert.equal(body.success, false);
    assert.equal(body.checks.sqlite.ok, false);
});

// ---------------------------------------------------------------------
// 2. Rota HTTP GET /ready.
// ---------------------------------------------------------------------
test('P3-2C: GET /ready 200 quando pronto (sem expor caminhos)', async () => {
    const { res, body } = await getReady();
    assert.equal(res.status, 200);
    assert.equal(body.success, true);
    assert.equal(body.status, 'ready');
    assert.equal(body.checks.shutdown.ok, true);
    assert.equal(body.checks.uploads.ok, true);
    assert.equal(body.checks.sqlite.ok, true);
    assert.equal(typeof body.timestamp, 'string');
    // Não deve vazar caminhos do filesystem.
    const raw = JSON.stringify(body);
    assert.equal(raw.includes(UPLOADS_DIR), false);
});

test('P3-2C: GET /ready 503 quando SQLite indisponível', async (t) => {
    const spy = t.mock.method(globalDirectory.db, 'prepare', () => {
        throw new Error('db fechado');
    });
    try {
        const { res, body } = await getReady();
        assert.equal(res.status, 503);
        assert.equal(body.status, 'not_ready');
        assert.equal(body.checks.sqlite.ok, false);
        assert.equal(body.checks.uploads.ok, true);
        assert.equal(spy.mock.callCount() > 0, true);
    } finally {
        spy.mock.restore();
    }
});

test('P3-2C: GET /ready 503 durante desligamento', async () => {
    // `isShuttingDown` é getter no módulo; força via redefine temporária.
    const descriptor = Object.getOwnPropertyDescriptor(lifecycle, 'isShuttingDown');
    Object.defineProperty(lifecycle, 'isShuttingDown', {
        configurable: true,
        get: () => true
    });
    try {
        const { res, body } = await getReady();
        assert.equal(res.status, 503);
        assert.equal(body.status, 'not_ready');
        assert.equal(body.checks.shutdown.ok, false);
    } finally {
        if (descriptor) Object.defineProperty(lifecycle, 'isShuttingDown', descriptor);
        else delete lifecycle.isShuttingDown;
    }
});
