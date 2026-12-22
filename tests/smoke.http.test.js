'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const path = require('node:path');

const _ROOT = path.join(__dirname, '..');

// =====================================================================
// REGRA CRÍTICA DE SEGURANÇA
// Intercepta `better-sqlite3` ANTES de carregar os routers, para que
// `src/globalDirectory.js` abra o banco em memória (e não o
// global_directory.db real). Assim o smoke test não escreve nada em disco.
// =====================================================================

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

// Só agora é seguro carregar os routers (sem import de server.js, que
// auto-conectaria as sessões reais salvas no disco).
const routes = require('../src/routes');
const evolutionRoutes = require('../src/evolutionRoutes');

const UNKNOWN_SESSION = '__sessao_inexistente__';

let server;
let baseUrl;

test.before(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api', routes);
    app.use(evolutionRoutes);
    app.use('/api', evolutionRoutes);

    await new Promise((resolve) => {
        server = app.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
});

test.after(async () => {
    if (!server) return;
    await new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
    });
});

test('GET /api/sessions → 200 e contrato { success, sessions }', async () => {
    const res = await fetch(`${baseUrl}/api/sessions`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.ok(Array.isArray(body.sessions));
});

test('GET /api/directory/stats → 200 e contrato { success, stats }', async () => {
    const res = await fetch(`${baseUrl}/api/directory/stats`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.ok(body.stats && typeof body.stats === 'object');
    assert.equal(typeof body.stats.totalIdentities, 'number');
});

test('GET /api/:session/status inexistente → 200 e status "not_found"', async () => {
    const res = await fetch(`${baseUrl}/api/${UNKNOWN_SESSION}/status`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.status, 'not_found');
});

test('GET /instance/fetchInstances → 200 e array', async () => {
    const res = await fetch(`${baseUrl}/instance/fetchInstances`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(Array.isArray(body));
});

test('GET /instance/connectionState/:instance inexistente → 404', async () => {
    const res = await fetch(`${baseUrl}/instance/connectionState/${UNKNOWN_SESSION}`);
    assert.equal(res.status, 404);
});

test('POST /api/:session/messages/text inexistente → 404 (requireConnection ativo)', async () => {
    const res = await fetch(`${baseUrl}/api/${UNKNOWN_SESSION}/messages/text`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ number: '5511999999999', text: 'smoke' })
    });
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(typeof body.error, 'string');
});
