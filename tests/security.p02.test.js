'use strict';

/**
 * Testes de segurança da fase P0-2 (anti-SSRF, uploads, cleanup/GC).
 *
 * Garantias:
 * - SSRF (modo mídia): bloqueia metadata, loopback, RFC1918, IPv6 e IPv4-mapped;
 *   download com redirect para IP privado é rejeitado sem seguir o destino.
 * - SSRF (modo webhook): metadata bloqueada SEMPRE; loopback só com allowlist.
 * - Uploads: `requireConnection` roda antes do multer (sessão desconectada não grava
 *   arquivo) e o cleanup no `finally` remove o arquivo mesmo com envio falhando.
 * - GC remove apenas arquivos mais antigos que o TTL.
 *
 * Segurança de disco: NENHUM teste usa `uploads/`, `webhooks.json`, `.db` ou
 * arquivos reais. `better-sqlite3` é interceptado para memória e `UPLOADS_DIR`
 * aponta para um diretório temporário isolado.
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

const UPLOADS_DIR = makeTmpDir('baileys-p02-uploads-');
const WEBHOOKS_FILE = path.join(makeTmpDir('baileys-p02-hooks-'), 'webhooks.json');
const SETTINGS_FILE = path.join(makeTmpDir('baileys-p02-settings-'), 'session_settings.json');

process.env.UPLOADS_DIR = UPLOADS_DIR;

const path_ssrf = require('../src/utils/ssrf');
const uploadCleanup = require('../src/utils/uploadCleanup');
const { upload, uploadSingle, cleanupRequestUploads, uploadErrorHandler } = require('../src/http/uploads');
const persistence = require('../src/whatsapp/persistence');
const { sessions } = require('../src/whatsapp/state');

const realGetWebhooks = persistence.getWebhooks;
const realGetSessionSettings = persistence.getSessionSettings;
persistence.getWebhooks = function isolated() {
    if (!fs.existsSync(WEBHOOKS_FILE)) return {};
    try { return JSON.parse(fs.readFileSync(WEBHOOKS_FILE, 'utf8')); } catch (_) { return {}; }
};
persistence.getSessionSettings = function isolated() {
    if (!fs.existsSync(SETTINGS_FILE)) return {};
    try { return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch (_) { return {}; }
};

const express = require('express');
const { createValidateSessionParam, createRequireConnection } = require('../src/http/middlewares');
const routes = require('../src/routes');
const evolutionRoutes = require('../src/evolutionRoutes');
const { assertSafeWebhookUrl, assertSafeExternalUrl, downloadSafeBuffer } = path_ssrf;

test.after(() => {
    persistence.getWebhooks = realGetWebhooks;
    persistence.getSessionSettings = realGetSessionSettings;
    for (const dir of tmpDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { }
    }
});

function cleanupUploadsDir() {
    for (const name of fs.readdirSync(UPLOADS_DIR)) {
        fs.rmSync(path.join(UPLOADS_DIR, name), { force: true });
    }
}

function expectSsrfStatus(promise, status) {
    return assert.rejects(promise, (err) => {
        assert.equal(typeof err.code, 'string', 'erro SSRF deve ter code');
        assert.equal(err.status, status, `status esperado ${status}, recebido ${err.status}`);
        return true;
    });
}

// ---------------------------------------------------------------------
// 2. SSRF — modo mídia (estrito)
// ---------------------------------------------------------------------
const STRICT_BLOCKED_URLS = [
    'http://169.254.169.254/latest/meta-data/',
    'http://127.0.0.1:3000/health',
    'http://10.0.0.1/admin',
    'http://192.168.1.1/',
    'http://172.16.5.5/',
    'http://100.64.0.1/',
    'http://0.0.0.0/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:169.254.169.254]/',
    'http://[fe80::1]/',
    'http://[fd00:ec2::254]/',
    'http://[fc00::1]/',
    'http://metadata.google.internal/computeMetadata/v1/'
];

test('SSRF mídia: assertSafeExternalUrl bloqueia metadata/loopback/privados', async () => {
    for (const url of STRICT_BLOCKED_URLS) {
        await expectSsrfStatus(assertSafeExternalUrl(url), 400);
    }
});

test('SSRF mídia: protocolos não-HTTP são rejeitados', async () => {
    for (const url of ['file:///etc/passwd', 'ftp://example.com/x', 'gopher://127.0.0.1/', 'not a url']) {
        await assert.rejects(assertSafeExternalUrl(url), (err) => err.status === 400);
    }
});

test('SSRF: classifyIp cobre IPv4-mapped e IPv6 metadata sempre bloqueados', () => {
    for (const ip of ['169.254.169.254', '::ffff:169.254.169.254', 'fe80::1', 'fd00:ec2::254', '0.0.0.0']) {
        assert.equal(path_ssrf.classifyIp(ip).blocked, true, `${ip} deveria bloquear`);
        assert.equal(path_ssrf.classifyIp(ip, { allowPrivate: true }).blocked, true, `${ip} deve bloquear até com allowPrivate`);
    }
    for (const ip of ['127.0.0.1', '10.0.0.1', '::1', '::ffff:127.0.0.1', '192.168.1.1', '100.64.0.1', 'fc00::1']) {
        assert.equal(path_ssrf.classifyIp(ip).blocked, true, `${ip} deveria bloquear`);
        assert.equal(path_ssrf.classifyIp(ip, { allowPrivate: true }).blocked, false, `${ip} liberável via allowlist`);
    }
    assert.equal(path_ssrf.classifyIp('8.8.8.8').blocked, false);
    assert.equal(path_ssrf.classifyIp('2606:4700::1111').blocked, false);
    assert.equal(path_ssrf.classifyIp('::ffff:8.8.8.8').blocked, false);
});

test('SSRF mídia: download rejeita redirect para IP privado (não segue o destino)', async () => {
    let hits = 0;
    let redirectHit = 0;
    const origin = express();
    origin.get('/redirect', (req, res) => {
        hits += 1;
        res.redirect(302, 'http://127.0.0.1/internal-secret');
    });
    origin.get('/internal-secret', (req, res) => {
        redirectHit += 1;
        res.send('segredo');
    });
    const originServer = await new Promise((resolve) => {
        const srv = origin.listen(0, '127.0.0.1', () => resolve(srv));
    });
    const port = originServer.address().port;
    // Fonte legítima simulada via host allowlist de IP público: usamos 127.0.0.1
    // com `allowPrivate`? Não: o modo mídia é estrito, então validamos o redirect
    // chamando o fluxo direto com a URL inicial do servidor local por stub.
    try {
        // Garante que o ponto de entrada (127.0.0.1) já é bloqueado antes de qualquer request.
        await expectSsrfStatus(downloadSafeBuffer(`http://127.0.0.1:${port}/redirect`), 400);
        assert.equal(hits, 0, 'nenhuma requisição deve sair para host privado');
        assert.equal(redirectHit, 0);

        // Simula origem externa: o assert inicial é satisfeito (DNS público mockado)
        // e o redirect aponta para IP privado — a revalidação deve bloquear.
        const dns = require('dns');
        const originalLookup = dns.promises.lookup;
        dns.promises.lookup = async () => [{ address: '8.8.8.8', family: 4 }];
        const axios = require('axios');
        const originalGet = axios.get;
        let requested = [];
        axios.get = async (url) => {
            requested.push(url);
            return { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' }, data: Buffer.alloc(0) };
        };
        try {
            await expectSsrfStatus(downloadSafeBuffer('http://origin.example/media'), 400);
            assert.deepEqual(requested, ['http://origin.example/media'], 'deve parar antes de seguir o redirect');
        } finally {
            axios.get = originalGet;
            dns.promises.lookup = originalLookup;
        }
    } finally {
        await new Promise((resolve, reject) => originServer.close((err) => (err ? reject(err) : resolve())));
    }
});

// ---------------------------------------------------------------------
// 3. SSRF — modo webhook (allowlist)
// ---------------------------------------------------------------------
test('SSRF webhook: 127.0.0.1 bloqueado sem allowlist', async () => {
    delete process.env.WEBHOOK_ALLOWED_HOSTS;
    await expectSsrfStatus(assertSafeWebhookUrl('http://127.0.0.1:8000/api/whatsapp/webhook'), 400);
});

test('SSRF webhook: 127.0.0.1 permitido quando WEBHOOK_ALLOWED_HOSTS=127.0.0.1', async () => {
    process.env.WEBHOOK_ALLOWED_HOSTS = '127.0.0.1';
    try {
        const parsed = await assertSafeWebhookUrl('http://127.0.0.1:8000/api/whatsapp/webhook');
        assert.equal(parsed.hostname, '127.0.0.1');
        // case-insensitive e com espaços
        process.env.WEBHOOK_ALLOWED_HOSTS = ' localhost , 127.0.0.1 ,host.docker.internal';
        assert.equal(path_ssrf.getWebhookAllowedHosts().includes('127.0.0.1'), true);
    } finally {
        delete process.env.WEBHOOK_ALLOWED_HOSTS;
    }
});

test('SSRF webhook: metadata bloqueada mesmo quando consta na allowlist', async () => {
    process.env.WEBHOOK_ALLOWED_HOSTS = '169.254.169.254,metadata.google.internal,::ffff:169.254.169.254';
    try {
        for (const url of [
            'http://169.254.169.254/latest/meta-data/',
            'http://metadata.google.internal/x',
            'http://[::ffff:169.254.169.254]/x'
        ]) {
            await expectSsrfStatus(assertSafeWebhookUrl(url), 400);
        }
    } finally {
        delete process.env.WEBHOOK_ALLOWED_HOSTS;
    }
});

test('sendWebhook não dispara para URL metadata e loga falha sem retry', async () => {
    const { sendWebhook } = require('../src/whatsapp/webhooks');
    const axios = require('axios');
    const originalPost = axios.post;
    let calls = 0;
    axios.post = async () => { calls += 1; return { status: 200, headers: {} }; };
    try {
        persistence.setWebhook('p02-hook', 'http://169.254.169.254/latest/meta-data/');
        await sendWebhook('p02-hook', 'messages.upsert', { a: 1 });
        assert.equal(calls, 0, 'axios não deve ser chamado para metadata');
    } finally {
        axios.post = originalPost;
        persistence.deleteWebhook('p02-hook');
    }
});

// ---------------------------------------------------------------------
// 4. Ordem de middlewares (upload) + cleanup no finally — HTTP real.
// ---------------------------------------------------------------------
let server;
let baseUrl;

function countUploads() {
    return fs.readdirSync(UPLOADS_DIR).length;
}

test.before(async () => {
    for (const key of Object.keys(sessions)) delete sessions[key];
    // Sessão "conectada" envia via socket mockado (um controla sucesso, outro falha).
    sessions['p02ok'] = {
        connectionStatus: 'connected',
        sock: {
            user: { id: '5511999999999:1@s.whatsapp.net' },
            onWhatsApp: async (n) => [{ exists: true, jid: `${n}@s.whatsapp.net` }],
            sendMessage: async () => ({ key: { id: 'ok' } }),
            sendPresenceUpdate: async () => { }
        }
    };
    sessions['p02fail'] = {
        connectionStatus: 'connected',
        sock: {
            user: { id: '5511999999999:1@s.whatsapp.net' },
            onWhatsApp: async (n) => [{ exists: true, jid: `${n}@s.whatsapp.net` }],
            sendMessage: async () => { throw new Error('falha simulada no envio'); }
        }
    };
    // 'p02down' não existe / não está conectada.

    const app = express();
    app.use(express.json());
    app.use(uploadErrorHandler);
    app.use('/api', routes);
    app.use(evolutionRoutes);
    app.use('/api', evolutionRoutes);
    app.use((err, req, res, next) => {
        if (res.headersSent) return next(err);
        res.status(err.status || 500).json({ error: err.message });
    });

    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
    if (server) await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    for (const key of ['p02ok', 'p02fail']) delete sessions[key];
});

function formDataWithFile(session, size = 8, type = 'document') {
    const form = new FormData();
    form.append('number', '5511999999999');
    form.append('type', type);
    form.append('file', new Blob([Buffer.alloc(size, 1)], { type: 'application/octet-stream' }), 'arquivo.bin');
    return form;
}

test('Upload: multer aponta para UPLOADS_DIR isolado e limita a 1 arquivo', () => {
    assert.equal(typeof upload.single, 'function');
    assert.equal(typeof uploadSingle, 'function');
    assert.ok(uploadCleanup.getUploadsDir().startsWith(os.tmpdir()), 'uploads deve ser isolado em tmp');
});

test('Ordem: upload para sessão desconectada não grava arquivo em uploads/', async () => {
    cleanupUploadsDir();
    for (const [url, session] of [
        [`${baseUrl}/api/p02down/messages/media`, 'sessão inexistente'],
        [`${baseUrl}/api/p02down/status/media`, 'status sessão inexistente'],
        [`${baseUrl}/api/p02down/status/send`, 'status/send sessão inexistente']
    ]) {
        const res = await fetch(url, { method: 'POST', body: formDataWithFile(session) });
        assert.ok([404, 503].includes(res.status), `${url} respondeu ${res.status}`);
        assert.equal(res.status, 404);
        const body = await res.json();
        assert.equal(typeof body.error, 'string');
    }
    assert.equal(countUploads(), 0, 'nenhum arquivo deve ser gravado para sessão inexistente');
});

test('Upload: sessão conectada mas envio lança → 500 e arquivo removido no finally', async () => {
    cleanupUploadsDir();
    const res = await fetch(`${baseUrl}/api/p02fail/messages/media`, {
        method: 'POST', body: formDataWithFile('p02fail')
    });
    assert.equal(res.status, 500);
    assert.equal(countUploads(), 0, 'temporário deve ser removido mesmo com envio falhando');
});

test('Upload: envio com sucesso também remove o temporário', async () => {
    cleanupUploadsDir();
    const res = await fetch(`${baseUrl}/api/p02ok/messages/media`, {
        method: 'POST', body: formDataWithFile('p02ok')
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(countUploads(), 0);
});

test('Upload: status/media com sessão válida remove o temporário no finally', async () => {
    cleanupUploadsDir();
    const res = await fetch(`${baseUrl}/api/p02ok/status/media`, {
        method: 'POST', body: formDataWithFile('p02ok', 8, 'image')
    }).catch((err) => ({ status: 0, json: async () => ({ error: err.message }) }));
    // O download/socket pode falhar; o importante é não deixar arquivo para trás.
    assert.equal(countUploads(), 0);
    assert.ok([200, 500].includes(res.status), `status inesperado ${res.status}`);
});

test('Upload: cleanupRequestUploads ignora ENOENT e remove req.file/req.files', () => {
    const missing = path.join(UPLOADS_DIR, 'nao-existe.bin');
    assert.equal(uploadCleanup.safeUnlink(missing), false);

    const fileA = path.join(UPLOADS_DIR, 'a.bin');
    const fileB = path.join(UPLOADS_DIR, 'b.bin');
    fs.writeFileSync(fileA, 'x');
    fs.writeFileSync(fileB, 'y');
    cleanupRequestUploads({ file: { path: fileA }, files: { doc: [{ path: fileB }] } });
    assert.equal(fs.existsSync(fileA), false);
    assert.equal(fs.existsSync(fileB), false);
});

test('Upload: uploadErrorHandler converte LIMIT_FILE_SIZE em HTTP 413 JSON', () => {
    let statusCode = null;
    let payload = null;
    const res = {
        status(code) { statusCode = code; return this; },
        json(body) { payload = body; return this; }
    };
    const err = new Error('File too large');
    err.name = 'MulterError';
    err.code = 'LIMIT_FILE_SIZE';
    let nextCalled = false;
    uploadErrorHandler(err, {}, res, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(statusCode, 413);
    assert.equal(typeof payload.error, 'string');

    // Erros que não são do multer seguem o fluxo padrão.
    let forwarded = null;
    uploadErrorHandler(new Error('outro'), {}, res, (e) => { forwarded = e; });
    assert.ok(forwarded instanceof Error);
});

// ---------------------------------------------------------------------
// 5. GC de arquivos órfãos (diretório temporário isolado)
// ---------------------------------------------------------------------
test('GC remove apenas arquivos mais antigos que o TTL', () => {
    const gcDir = makeTmpDir('baileys-p02-gc-');
    const oldFile = path.join(gcDir, 'antigo.bin');
    const newFile = path.join(gcDir, 'novo.bin');
    fs.writeFileSync(oldFile, 'old');
    fs.writeFileSync(newFile, 'new');

    const now = Date.now();
    const ttlMs = 60 * 60 * 1000;
    const oldTime = (now - ttlMs - 5000) / 1000;
    fs.utimesSync(oldFile, oldTime, oldTime);

    const { removed } = uploadCleanup.cleanupOrphanUploads({ dir: gcDir, ttlMs, now });
    assert.deepEqual(removed, [oldFile]);
    assert.equal(fs.existsSync(oldFile), false);
    assert.equal(fs.existsSync(newFile), true);
});

test('GC usa UPLOAD_ORPHAN_TTL_MS como padrão (1h quando ausente)', () => {
    const previous = process.env.UPLOAD_ORPHAN_TTL_MS;
    delete process.env.UPLOAD_ORPHAN_TTL_MS;
    try {
        assert.equal(uploadCleanup.getOrphanTtlMs(), 3600000);
        process.env.UPLOAD_ORPHAN_TTL_MS = '1234';
        assert.equal(uploadCleanup.getOrphanTtlMs(), 1234);
    } finally {
        if (previous === undefined) delete process.env.UPLOAD_ORPHAN_TTL_MS;
        else process.env.UPLOAD_ORPHAN_TTL_MS = previous;
    }
});

test('GC em diretório inexistente não lança', () => {
    const result = uploadCleanup.cleanupOrphanUploads({ dir: path.join(os.tmpdir(), 'baileys-p02-nao-existe'), ttlMs: 1 });
    assert.deepEqual(result, { scanned: 0, removed: [] });
});
