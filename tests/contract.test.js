'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SNAPSHOT_DIR = path.join(__dirname, 'snapshots');
const SNAPSHOT_FILE = path.join(SNAPSHOT_DIR, 'contracts.json');

process.env.UPDATE_SNAPSHOT = process.env.UPDATE_SNAPSHOT || '';

function collectExports(moduleExports) {
    const keys = Object.keys(moduleExports).sort();
    const types = {};
    for (const key of keys) {
        types[key] = typeof moduleExports[key];
    }
    return { keys, types };
}

function extractExpressRoutes(router, mountPath = '') {
    const routes = [];
    const stack = Array.isArray(router && router.stack) ? router.stack : [];

    for (const layer of stack) {
        if (layer.route) {
            const routePath = layer.route.path;
            const fullPath = joinPaths(mountPath, routePath);
            const methods = Object.keys(layer.route.methods || {});
            for (const method of methods) {
                routes.push(`${method.toUpperCase()} ${fullPath}`);
            }
            continue;
        }

        if (layer.name === 'router' && layer.handle) {
            const subMount = extractMountPath(layer) || mountPath;
            const subRouter = getSubRouter(layer.handle);
            routes.push(...extractExpressRoutes(subRouter, joinPaths(mountPath, subMount)));
        }
    }

    return routes;
}

function joinPaths(base, sub) {
    if (!base) return sub || '/';
    if (!sub) return base;
    const left = base.endsWith('/') ? base.slice(0, -1) : base;
    const right = sub.startsWith('/') ? sub : `/${sub}`;
    return `${left}${right}` || '/';
}

function extractMountPath(layer) {
    const matcher = layer.matchers && layer.matchers[0];
    if (typeof matcher === 'function') return null;
    if (layer.regexp && layer.regexp.fast_slash) return '';
    const source = layer.path;
    if (typeof source === 'string') return source;
    return null;
}

function getSubRouter(handle) {
    if (typeof handle === 'function') {
        return handle;
    }
    if (handle && Array.isArray(handle.stack)) {
        return handle;
    }
    return handle;
}

function loadWhatsappContract() {
    const whatsapp = require(path.join(ROOT, 'src', 'whatsapp'));
    return collectExports(whatsapp);
}

function loadRouteContracts() {
    const routes = require(path.join(ROOT, 'src', 'routes'));
    const evolutionRoutes = require(path.join(ROOT, 'src', 'evolutionRoutes'));
    return {
        routes: extractExpressRoutes(routes),
        evolutionRoutes: extractExpressRoutes(evolutionRoutes),
    };
}

function buildContract() {
    const whatsapp = loadWhatsappContract();
    const routeContracts = loadRouteContracts();
    return {
        whatsapp,
        routes: routeContracts.routes,
        evolutionRoutes: routeContracts.evolutionRoutes,
    };
}

function maybeUpdateSnapshot(current) {
    if (process.env.UPDATE_SNAPSHOT !== '1') return false;
    fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
    fs.writeFileSync(SNAPSHOT_FILE, JSON.stringify(current, null, 2) + '\n');
    console.log(`Snapshot gravado: ${path.relative(ROOT, SNAPSHOT_FILE)}`);
    console.log(`  exports whatsapp : ${current.whatsapp.keys.length}`);
    console.log(`  rotas routes     : ${current.routes.length}`);
    console.log(`  rotas evolution  : ${current.evolutionRoutes.length}`);
    return true;
}

function readExpectedSnapshot() {
    assert.ok(fs.existsSync(SNAPSHOT_FILE), `Snapshot ausente: ${SNAPSHOT_FILE}. Rode npm run test:snapshot.`);
    return JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8'));
}

test('whatsapp exports', () => {
    const current = loadWhatsappContract();
    const expected = readExpectedSnapshot();
    if (maybeUpdateSnapshot(buildContract())) return;

    assert.equal(current.keys.length, expected.whatsapp.keys.length, 'Número de exports do whatsapp mudou.');
    assert.deepEqual(current, expected.whatsapp, 'Contrato de exports do whatsapp mudou.');
});

test('native routes', () => {
    const current = extractExpressRoutes(require(path.join(ROOT, 'src', 'routes')));
    const expected = readExpectedSnapshot();
    if (maybeUpdateSnapshot(buildContract())) return;

    assert.equal(current.length, expected.routes.length, 'Número de rotas nativas mudou.');
    assert.deepEqual(current, expected.routes, 'Contrato/ordem das rotas nativas mudou.');
});

test('evolution routes', () => {
    const current = extractExpressRoutes(require(path.join(ROOT, 'src', 'evolutionRoutes')));
    const expected = readExpectedSnapshot();
    if (maybeUpdateSnapshot(buildContract())) return;

    assert.equal(current.length, expected.evolutionRoutes.length, 'Número de rotas Evolution mudou.');
    assert.deepEqual(current, expected.evolutionRoutes, 'Contrato/ordem das rotas Evolution mudou.');
});
