'use strict';

/**
 * Testes da fase P1-1 (estabilidade):
 * - pragmas WAL/busy_timeout/synchronous em banco temporário;
 * - separação `resetSession` (preserva dados) vs `deleteSession` (limpeza total);
 * - shutdown gracioso (HTTP, SSE, reconexão bloqueada, checkpoint+close SQLite).
 *
 * Isolamento total:
 * - `better-sqlite3` real é usado, mas SEMPRE em diretórios temporários
 *   (`fs.mkdtempSync(os.tmpdir())`). Nada toca em `global_directory.db`,
 *   `webhooks.json`, `session_settings.json`, `labels_*.json` ou `uploads/` reais.
 * - `persistence` é carregado normalmente, mas `state.BASE_DIR`, `getWebhooks`,
 *   `getSessionSettings` e `saveWebhooks` são redirecionados para tmp antes de
 *   carregar `lifecycle`/`sqliteAuthState` (que capturam essas referências).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// ---------------------------------------------------------------------
// 0. Diretórios temporários isolados.
// ---------------------------------------------------------------------
const tmpDirs = [];
function makeTmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
}

const AUTH_BASE = makeTmpDir('baileys-p11-auth-');       // SQLite de auth + labels
const PERSIST_BASE = makeTmpDir('baileys-p11-persist-'); // webhooks/settings
const WEBHOOKS_FILE = path.join(PERSIST_BASE, 'webhooks.json');
const SETTINGS_FILE = path.join(PERSIST_BASE, 'session_settings.json');

const state = require('../src/whatsapp/state');

// Redirect de persistência ANTES de carregar `persistence` (que destrincha estes
// paths no load). Tudo vai para diretórios temporários isolados.
state.BASE_DIR = AUTH_BASE;
state.WEBHOOKS_FILE = WEBHOOKS_FILE;
state.SESSION_SETTINGS_FILE = SETTINGS_FILE;

const sqliteAuthState = require('../src/sqliteAuthState');
const { useSQLiteAuthState, resolveSessionDbPath } = sqliteAuthState;
const lifecycle = require('../src/whatsapp/lifecycle');
const { createConnectionUpdateHandler } = require('../src/whatsapp/connectionHandler');
const { addSseClient, getSseClientCount, closeAllSseClients } = require('../src/http/sseClients');
const { createGracefulShutdown } = require('../src/http/shutdown');

const { sessions } = state;

test.after(() => {
    for (const dir of tmpDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    }
});

// ---------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------
const walk = (p) => [p, `${p}-wal`, `${p}-shm`];
const anyExists = (paths) => paths.some((p) => fs.existsSync(p));

function seedPersistence(sessionId) {
    fs.writeFileSync(WEBHOOKS_FILE, JSON.stringify({
        [sessionId]: { url: 'https://example.test/hook', secret: 'hush' },
        other_session: 'https://example.test/other'
    }, null, 2));
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify({
        [sessionId]: { showOnline: true, buttonMode: 'dual' },
        other_session: { showOnline: false }
    }, null, 2));
    // `persistence` resolve labels via `state.BASE_DIR` (= AUTH_BASE no teste).
    fs.writeFileSync(path.join(AUTH_BASE, `labels_${sessionId}.json`), JSON.stringify({ 1: 'vip' }));
}

/**
 * Cria um banco de auth real em tmp para `sessionId` e, opcionalmente,
 * cria arquivos `-wal`/`-shm` (abrindo em WAL e deixando o banco aberto).
 */
async function createAuthDb(sessionId, { open } = {}) {
    const auth = await useSQLiteAuthState(sessionId, AUTH_BASE);
    await auth.saveCreds();
    if (!open) {
        auth.close();
    }
    // Garante presença de -wal/-shm no disco (o WAL mantém ambos enquanto aberto).
    if (open && !anyExists([`${auth.dbPath}-wal`, `${auth.dbPath}-shm`])) {
        // Fallback: cria arquivos vazios só para validar a remoção.
        fs.writeFileSync(`${auth.dbPath}-wal`, '');
        fs.writeFileSync(`${auth.dbPath}-shm`, '');
    }
    return auth;
}

function fakeSess(overrides = {}) {
    const calls = { logout: 0, removeAllListeners: 0, wsClose: 0, end: 0, flushSave: 0, close: 0 };
    const sess = {
        sock: {
            logout: async () => { calls.logout += 1; },
            ev: { removeAllListeners: () => { calls.removeAllListeners += 1; } },
            ws: { close: () => { calls.wsClose += 1; } },
            end: () => { calls.end += 1; }
        },
        store: { flushSave: () => { calls.flushSave += 1; } },
        authDb: { close: () => { calls.close += 1; } },
        reconnectTimer: null,
        stableTimer: null,
        connectionStatus: 'connected',
        ...overrides
    };
    return { sess, calls };
}

// ---------------------------------------------------------------------
// 1. Pragmas WAL.
// ---------------------------------------------------------------------
test('P1-1: sqliteAuthState abre em WAL, synchronous NORMAL e busy_timeout 5000', async () => {
    const sessionId = 'p11_pragmas';
    const auth = await useSQLiteAuthState(sessionId, AUTH_BASE);
    try {
        const Database = require('better-sqlite3');
        // journal_mode é persistido no arquivo: uma nova conexão o lê como 'wal'.
        const db = new Database(resolveSessionDbPath(sessionId, AUTH_BASE));
        try {
            const mode = db.pragma('journal_mode')[0].journal_mode;
            assert.equal(String(mode).toLowerCase(), 'wal', 'journal_mode deve ser wal (persistido)');
        } finally {
            db.close();
        }

        // synchronous/busy_timeout são por conexão: valida via helper padrão.
        const { applyStandardPragmas } = require('../src/utils/sqlite');
        const probe = new Database(resolveSessionDbPath(sessionId, AUTH_BASE));
        try {
            applyStandardPragmas(probe);
            assert.equal(probe.pragma('synchronous')[0].synchronous, 1, 'synchronous = NORMAL (1)');
            assert.equal(probe.pragma('busy_timeout')[0].timeout, 5000, 'busy_timeout = 5000');
            assert.equal(probe.pragma('journal_mode')[0].journal_mode, 'wal');
        } finally {
            probe.close();
        }
    } finally {
        auth.close();
        sqliteAuthState.deleteSQLiteSession(sessionId, AUTH_BASE);
    }
});

test('P1-1: forward-only — abrir sessão gera arquivo SQLite de auth (WAL persistido)', async () => {
    const sessionId = 'p11_open_pragmas';
    const auth = await useSQLiteAuthState(sessionId, AUTH_BASE);
    try {
        assert.ok(fs.existsSync(auth.dbPath), 'arquivo .db criado');
        const Database = require('better-sqlite3');
        const db = new Database(resolveSessionDbPath(sessionId, AUTH_BASE));
        const mode = db.pragma('journal_mode')[0].journal_mode;
        db.close();
        assert.equal(mode, 'wal');
    } finally {
        auth.close();
        sqliteAuthState.deleteSQLiteSession(sessionId, AUTH_BASE);
    }
});

// ---------------------------------------------------------------------
// 2. resetSession: apaga auth SQLite, preserva webhooks/settings/labels.
// ---------------------------------------------------------------------
test('P1-1: resetSession apaga SQLite de auth (+wal/+shm) e preserva webhooks/settings/labels', async () => {
    const sessionId = 'p11_reset';
    seedPersistence(sessionId);
    const { sess } = fakeSess();
    sessions[sessionId] = sess;
    const auth = await createAuthDb(sessionId, { open: true });
    const dbPaths = walk(auth.dbPath);
    assert.ok(fs.existsSync(auth.dbPath), 'db deve existir antes do reset');
    assert.ok(anyExists([`${auth.dbPath}-wal`, `${auth.dbPath}-shm`]), 'wal/shm devem existir antes do reset');

    await lifecycle.resetSession(sessionId);

    assert.equal(anyExists(dbPaths), false, 'SQLite de auth, -wal e -shm devem ser removidos');
    assert.equal(sessions[sessionId], undefined, 'estado de auth em memória deve ser limpo');
    assert.equal(fs.existsSync(path.join(AUTH_BASE, `labels_${sessionId}.json`)), true, 'labels preservados');

    const webhooks = JSON.parse(fs.readFileSync(WEBHOOKS_FILE, 'utf8'));
    const settings = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    assert.deepEqual(webhooks[sessionId], { url: 'https://example.test/hook', secret: 'hush' });
    assert.equal(webhooks.other_session, 'https://example.test/other');
    assert.equal(settings[sessionId].showOnline, true);
    assert.equal(settings[sessionId].buttonMode, 'dual');
});

test('P1-1: resetSession fecha o socket e a conexão SQLite sem disparar reset posterior', async () => {
    const sessionId = 'p11_reset_close';
    seedPersistence(sessionId);
    const { sess, calls } = fakeSess();
    sessions[sessionId] = sess;

    await lifecycle.resetSession(sessionId);
    assert.equal(calls.removeAllListeners, 1, 'listeners removidos');
    assert.equal(calls.wsClose, 1, 'socket fechado');
    assert.equal(calls.close, 1, 'authDb.close() chamado');
    assert.equal(calls.flushSave, 1, 'store.flushSave() chamado');
});

// ---------------------------------------------------------------------
// 3. deleteSession: limpeza total.
// ---------------------------------------------------------------------
test('P1-1: deleteSession apaga SQLite de auth E labels/settings/webhook da sessão', async () => {
    const sessionId = 'p11_delete';
    seedPersistence(sessionId);
    const { sess } = fakeSess();
    sessions[sessionId] = sess;
    const auth = await createAuthDb(sessionId, { open: true });
    const dbPaths = walk(auth.dbPath);
    const labelsFile = path.join(AUTH_BASE, `labels_${sessionId}.json`);
    assert.ok(fs.existsSync(labelsFile));

    await lifecycle.deleteSession(sessionId);

    assert.equal(anyExists(dbPaths), false, 'SQLite de auth (-wal/-shm) removido');
    assert.equal(fs.existsSync(labelsFile), false, 'labels removidos');
    assert.equal(sessions[sessionId], undefined);

    const webhooks = JSON.parse(fs.readFileSync(WEBHOOKS_FILE, 'utf8'));
    const settings = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    assert.equal(Object.prototype.hasOwnProperty.call(webhooks, sessionId), false, 'webhook removido');
    assert.equal(Object.prototype.hasOwnProperty.call(settings, sessionId), false, 'settings removido');
    // Demais sessões intactas.
    assert.equal(webhooks.other_session, 'https://example.test/other');
    assert.ok(settings.other_session);
});

test('P1-1: deleteSession rejeita identificadores inválidos sem tocar no disco', async () => {
    await assert.rejects(
        () => lifecycle.deleteSession('../etc/passwd'),
        (err) => err.code === 'INVALID_SESSION_ID',
        'id inválido deve rejeitar antes de qualquer I/O'
    );
    await assert.rejects(
        () => lifecycle.resetSession('a/b'),
        (err) => err.code === 'INVALID_SESSION_ID'
    );
    // Nada foi criado/removido fora do base.
    assert.equal(fs.existsSync(path.join(AUTH_BASE, 'etc')), false);
});

// ---------------------------------------------------------------------
// 4. Shutdown gracioso.
// ---------------------------------------------------------------------
test('P1-1: gracefulShutdown fecha SQLite (checkpoint+close), SSE, servidor e é idempotente', async () => {
    // Servidor HTTP real mínimo com uma rota.
    const http = require('node:http');
    const server = http.createServer((req, res) => { res.end('ok'); });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    // Cliente SSE ativo (stream keep-alive que travaria `server.close()` sozinho).
    const sseClosed = new Promise((resolve) => {
        const sseReq = http.get({ host: '127.0.0.1', port, path: '/stream' }, (sseRes) => {
            sseRes.on('data', () => {});
            sseRes.on('end', resolve);
            sseRes.on('close', resolve);
        });
        sseReq.on('error', () => resolve());
    });
    // Registra um cliente SSE no rastreador compartilhado (como faz src/routes/sse.js).
    let sseEnded = false;
    const trackedSse = { write: () => {}, end: () => { sseEnded = true; } };
    addSseClient(trackedSse, null);
    assert.equal(getSseClientCount(), 1, 'cliente SSE rastreado');

    // Sessão com SQLite de auth real aberto + socket fake.
    const sessionId = 'p11_shutdown';
    seedPersistence(sessionId);
    const auth = await createAuthDb(sessionId, { open: true });
    const { sess, calls } = fakeSess({ authDb: auth });
    sessions[sessionId] = sess;

    let exitCode = null;
    let exited = false;
    const globalClosed = { count: 0 };
    const shutdown = createGracefulShutdown({
        sessions,
        getServer: () => server,
        closeGlobalDirectory: () => { globalClosed.count += 1; },
        log: () => {},
        exit: (code) => { exitCode = code; exited = true; },
        timeoutMs: 5000
    });

    const result1 = shutdown('SIGTERM');
    const result2 = shutdown('SIGINT'); // repetido: deve ser ignorado
    assert.equal(result1, result2, 'chamadas repetidas retornam a mesma promise (idempotente)');
    await result1;

    assert.equal(exited, true, 'exit() chamado');
    assert.equal(exitCode, 0, 'saída limpa com código 0');
    assert.equal(globalClosed.count, 1, 'globalDirectory fechado exatamente uma vez');

    // Sessão: timers zerados, socket fechado, SQLite fechado (authority real).
    assert.equal(calls.wsClose, 1, 'socket Baileys fechado');
    assert.equal(anyExists(walk(auth.dbPath)), true, 'arquivo de auth não é apagado pelo shutdown');
    // Banco deve estar fechado: reabrir valida que não há lock/transação aberta.
    const Database = require('better-sqlite3');
    const reopened = new Database(auth.dbPath);
    try {
        const count = reopened.prepare('SELECT COUNT(*) AS c FROM auth_state').get().c;
        assert.ok(count >= 1, 'creds persistidas');
    } finally {
        reopened.close();
    }

    // SSE encerrado e rastreador limpo.
    assert.equal(sseEnded, true, 'resposta SSE encerrada');
    assert.equal(getSseClientCount(), 0, 'rastreador SSE limpo após shutdown');
    await sseClosed;

    // Servidor HTTP não aceita mais conexões.
    await assert.rejects(
        () => new Promise((resolve, reject) => {
            const r = http.get({ host: '127.0.0.1', port, path: '/' }, resolve);
            r.on('error', reject);
        }),
        /ECONNREFUSED/,
        'servidor deve parar de aceitar conexões'
    );

    sqliteAuthState.deleteSQLiteSession(sessionId, AUTH_BASE);
    sessions[sessionId] = undefined;
    delete sessions[sessionId];
    closeAllSseClients();
});

test('P1-1: gracefulShutdown arma timeout de segurança (unref) que força exit(1)', async () => {
    // Servidor que nunca conclui `close()` (simula travamento) => timeout dispara.
    const stuckServer = { close: () => { /* nunca chama o callback */ } };
    const exitCodes = [];
    const timerRefs = [];
    const fakeSetTimer = (fn, ms) => {
        assert.equal(ms, 10000, 'timeout padrão de ~10s');
        const handle = { unrefCalled: false, unref() { this.unrefCalled = true; }, fire: fn };
        timerRefs.push(handle);
        return handle;
    };

    const shutdown = createGracefulShutdown({
        sessions: {},
        getServer: () => stuckServer,
        closeGlobalDirectory: () => {},
        log: () => {},
        exit: (code) => { exitCodes.push(code); },
        setTimer: fakeSetTimer
    });

    shutdown('SIGTERM');
    assert.equal(timerRefs.length, 1, 'timer de segurança armado');
    assert.equal(timerRefs[0].unrefCalled, true, 'timer de segurança deve ser unref()');

    // Dispara o timeout manualmente (sem esperar 10s).
    timerRefs[0].fire();
    assert.deepEqual(exitCodes, [1], 'timeout força exit(1)');
});

test('P1-1: durante shutdown o connectionHandler não agenda reconexão', async () => {
    const sessionId = 'p11_no_reconnect';
    const sock = { ev: { on: () => {} }, ws: { close: () => {} } };
    sessions[sessionId] = {
        sock,
        isConnecting: true,
        reconnectAttempts: 0,
        reconnectTimer: null,
        stableTimer: null,
        connectionStatus: 'connecting'
    };
    const handler = createConnectionUpdateHandler(sessionId, sock);

    // Simula flag de shutdown ativa (via getter do lifecycle).
    const original = lifecycle.isShuttingDown;
    assert.equal(typeof original, 'boolean');

    // resetSession NÃO deve ser chamado; validamos monitorando reconnectTimer.
    // Forçamos o estado de shutdown usando a API pública de shutdown do módulo.
    const shutdown = require('../src/whatsapp/lifecycle');
    // Chama gracefulShutdown (idempotente) só para marcar a flag — sem servidor.
    // Evita process.exit real substituindo o handler por um no-op.
    shutdown.setShutdownHandler(async () => {});
    await shutdown.gracefulShutdown('SIGTERM');
    assert.equal(shutdown.isShuttingDown, true, 'flag isShuttingDown marcada');

    await handler({ connection: 'close', lastDisconnect: { error: { message: 'x', output: { statusCode: 428 } } } });

    assert.equal(sessions[sessionId].reconnectTimer, null, 'nenhum reconexão agendada durante shutdown');
    assert.equal(sessions[sessionId].connectionStatus, 'disconnected');

    delete sessions[sessionId];
});
