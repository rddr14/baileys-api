'use strict';

/**
 * Testes temáticos da Fase 6 — limpeza-segura.
 *
 * Isolamento TOTAL: `better-sqlite3` é interceptado (require.cache) e o banco
 * do diretório (global + script) abre em `:memory:`. O script CLI
 * `scripts/cleanup-global-directory.js` é executado como PROCESSO filho com um
 * banco SQLite temporário (`os.tmpdir()`), via `CLEANUP_DB_PATH` só para o
 * teste. Nenhum acesso ao `global_directory.db` real.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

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
    id: sqliteEntry,
    filename: sqliteEntry,
    loaded: true,
    exports: InMemoryDatabase
};

const globalDirectory = require('../../src/globalDirectory');
const { applySchema } = require('../../src/globalDirectorySchema');
const { runDirectoryCleanup, readOnlyDryRun: ReadOnlyDryRun, NINETY_DAYS_MS } = require('../../src/globalDirectoryCleanup');

const db = globalDirectory.db;
const NOW = 1_800_000_000_000; // relógio fixo: determinismo das janelas de 90 dias.
const OLD = NOW - NINETY_DAYS_MS - 24 * 60 * 60 * 1000;
const RECENT = NOW - 24 * 60 * 60 * 1000;

const tmpDirs = [];
function makeTmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
}

test.after(() => {
    globalDirectory.closeGlobalDirectory();
    for (const dir of tmpDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    }
});

function resetDb() {
    // Ordem resiliente: limpa dependentes antes dos pais. (`lid_pn_map.
    // phone_e164` referencia `identities`; linhas legadas sem FK não bloqueiam.)
    db.prepare(`DELETE FROM session_contacts`).run();
    db.prepare(`DELETE FROM lid_pn_map`).run();
    db.prepare(`PRAGMA foreign_keys = OFF`).run();
    db.prepare(`DELETE FROM identities`).run();
    db.prepare(`PRAGMA foreign_keys = ON`).run();
}

/** Insere uma identidade crua (sem passar pelos guardrails de escrita). */
function insertIdentity(phone, fields = {}) {
    const {
        lid = null, pushName = null, verifiedName = null, updatedAt = RECENT
    } = fields;
    db.prepare(
        `INSERT INTO identities (phone_e164, phone_last8, jid, lid, push_name, verified_name, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(phone, phone.slice(-8), `${phone}@s.whatsapp.net`, lid, pushName, verifiedName, updatedAt);
}

/** Insere um contato de sessão cru (TTL explícito). */
function insertSessionContact(sessionId, phone, sourceType, expiresAt) {
    db.prepare(
        `INSERT INTO session_contacts (session_id, phone_e164, addressbook_name, crm_name, source_type, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
        sessionId,
        phone,
        sourceType === 'crm' ? null : `Nome ${sourceType}`,
        sourceType === 'crm' ? 'CRM Cliente' : null,
        sourceType,
        RECENT,
        expiresAt
    );
}

function insertLidMap(lid, phone) {
    db.prepare(
        `INSERT OR REPLACE INTO lid_pn_map (lid, phone_e164, jid, phone_last8, updated_at)
         VALUES (?, ?, ?, ?, ?)`
    ).run(lid, phone, `${phone}@s.whatsapp.net`, phone.slice(-8), RECENT);
}

function counts() {
    const one = (table) => db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get().cnt;
    return { identities: one('identities'), sessionContacts: one('session_contacts'), lidPnMap: one('lid_pn_map') };
}

/** Mapeamentos `lid_pn_map` sem identidade correspondente (órfãos reais). */
function orphanMappings() {
    return db.prepare(
        `SELECT lid FROM lid_pn_map
         WHERE NOT EXISTS (SELECT 1 FROM identities i WHERE i.phone_e164 = lid_pn_map.phone_e164)`
    ).all();
}

/**
 * Cenário completo: 2 vencidos + manual/crm protegidos + LID antigo +
 * identidade inativa removível + mapeamento órfão.
 */
function seedScenario() {
    insertIdentity('5561999998888', { pushName: 'Push Novo', updatedAt: RECENT });
    insertIdentity('5561988887777', { lid: '101@lid', pushName: 'Push Antigo', updatedAt: OLD });
    insertIdentity('5561977776666', { verifiedName: 'Empresa', pushName: 'Push Muito Antigo', updatedAt: OLD });
    insertIdentity('5561966665555', { pushName: null, updatedAt: OLD }); // removível
    insertIdentity('5561955554444', { updatedAt: RECENT }); // recente: preservada

    insertSessionContact('session_alpha', '5561999998888', 'agenda', NOW - 1000); // vencido
    insertSessionContact('session_alpha', '5561988887777', 'manual', null); // protegido
    insertSessionContact('session_beta', '5561988887777', 'crm', null); // protegido
    insertSessionContact('session_beta', '5561977776666', 'vcard', NOW - 5000); // vencido
    insertSessionContact('session_beta', '5561966665555', 'manual', null); // protege contra deleção

    insertLidMap('101@lid', '5561988887777'); // LID válido
    insertLidMap('202@lid', '5561955554444'); // LID válido
    // Órfão real: identidade removida DE FORA (banco legado, sem a FK aplicada
    // na época). O delete é feito numa cópia crua (driver puro, sem
    // `foreign_keys = ON`), então o mapa `303@lid` sobrevive como órfão.
    // Órfão real: identidade removida DE FORA (banco legado, sem a FK na
    // época). Com FKs ativas o DELETE cascatearia e levaria o mapa junto, logo
    // o pragma é desligado apenas para este DELETE (escopo local ao statement).
    insertIdentity('5511900000000', { updatedAt: RECENT });
    insertLidMap('303@lid', '5511900000000');
    db.pragma('foreign_keys = OFF');
    db.prepare(`DELETE FROM identities WHERE phone_e164 = '5511900000000'`).run();
    db.pragma('foreign_keys = ON');
}

test.beforeEach(() => resetDb());

// ---------------------------------------------------------------------
// 1. Dry-run: contagens exatas, banco 100% inalterado.
// ---------------------------------------------------------------------
test('F6 dry-run: reporta contagens exatas sem alterar o banco', () => {
    seedScenario();
    const before = counts();
    const snapshot = db.prepare(`SELECT * FROM identities ORDER BY phone_e164`).all();

    const logs = [];
    // Guardrail do cenário: o seed precisa produzir EXATAMENTE um órfão.
    assert.deepEqual(orphanMappings().map((r) => r.lid), ['303@lid']);
    const report = runDirectoryCleanup(db, { dryRun: true, now: NOW, log: (m) => logs.push(m) });

    assert.equal(report.dryRun, true);
    assert.equal(report.expiredSessionContacts.count, 2);
    assert.equal(report.stalePushNames.count, 2, 'push_name antigo em 2 identities');
    assert.equal(report.staleIdentities.count, 0, 'linha antiga tem session_contacts (manual)');
    assert.equal(report.orphanLidMappings.count, 1);
    // Modo dry-run: `changes` descreve o que SERIA feito, sem tocar no banco.
    assert.equal(report.expiredSessionContacts.changes, 2);
    assert.equal(report.stalePushNames.changes, 2);
    assert.deepEqual(report.remaining, { identities: before.identities, lidPnMap: before.lidPnMap, sessionContacts: before.sessionContacts });

    assert.deepEqual(counts(), before, 'contagens intactas após dry-run');
    assert.deepEqual(db.prepare(`SELECT * FROM identities ORDER BY phone_e164`).all(), snapshot);
    assert.equal(logs.length, 4, 'uma linha de log por etapa');
});

// ---------------------------------------------------------------------
// 2. Modo real: TTL apenas em session_contacts vencidos.
// ---------------------------------------------------------------------
test('F6 real: remove apenas session_contacts vencidos e preserva manual/crm', () => {
    seedScenario();
    runDirectoryCleanup(db, { now: NOW });

    const rows = db.prepare(`SELECT session_id, phone_e164, source_type FROM session_contacts ORDER BY phone_e164, session_id`).all();
    assert.deepEqual(rows, [
        { session_id: 'session_beta', phone_e164: '5561966665555', source_type: 'manual' },
        { session_id: 'session_alpha', phone_e164: '5561988887777', source_type: 'manual' },
        { session_id: 'session_beta', phone_e164: '5561988887777', source_type: 'crm' }
    ]);
    assert.equal(db.prepare(
        `SELECT COUNT(*) AS cnt FROM session_contacts WHERE expires_at IS NOT NULL`
    ).get().cnt, 0, 'nenhum vencido restante');
});

// ---------------------------------------------------------------------
// 3. push_name antigo: vira NULL sem perder linha/lid/verified_name.
// ---------------------------------------------------------------------
test('F6 real: push_name antigo é limpo sem deletar linha nem perder lid', () => {
    seedScenario();
    runDirectoryCleanup(db, { now: NOW });

    const comLid = db.prepare(`SELECT * FROM identities WHERE phone_e164 = '5561988887777'`).get();
    assert.ok(comLid, 'linha antiga COM lid permanece');
    assert.equal(comLid.lid, '101@lid');
    assert.equal(comLid.push_name, null, 'push_name antigo limpo');

    const verificado = db.prepare(`SELECT * FROM identities WHERE phone_e164 = '5561977776666'`).get();
    assert.ok(verificado, 'linha com verified_name permanece');
    assert.equal(verificado.verified_name, 'Empresa');
    assert.equal(verificado.push_name, null);

    const novo = db.prepare(`SELECT * FROM identities WHERE phone_e164 = '5561999998888'`).get();
    assert.equal(novo.push_name, 'Push Novo', 'push_name recente preservado');
});

// ---------------------------------------------------------------------
// 4. Identidades: remove só inativas sem lid/verified/session_contacts.
// ---------------------------------------------------------------------
test('F6 real: remove identity antiga sem lid/verified e preserva as demais', () => {
    seedScenario();
    // Remove o contato manual que protegia a linha, expondo a regra de deleção.
    db.prepare(`DELETE FROM session_contacts WHERE phone_e164 = '5561966665555'`).run();
    runDirectoryCleanup(db, { now: NOW });

    assert.equal(db.prepare(`SELECT COUNT(*) AS cnt FROM identities WHERE phone_e164 = '5561966665555'`).get().cnt, 0);
    for (const phone of ['5561999998888', '5561988887777', '5561977776666', '5561955554444']) {
        assert.ok(db.prepare(`SELECT 1 FROM identities WHERE phone_e164 = ?`).get(phone), `preserva ${phone}`);
    }
});

test('F6 real: identity antiga sem lid mas com session_contacts é preservada', () => {
    insertIdentity('5561944443333', { updatedAt: OLD });
    insertSessionContact('session_alpha', '5561944443333', 'manual', null);
    runDirectoryCleanup(db, { now: NOW });
    assert.ok(db.prepare(`SELECT 1 FROM identities WHERE phone_e164 = '5561944443333'`).get());
});

// ---------------------------------------------------------------------
// 5. lid_pn_map: só órfãos; LIDs válidos (mesmo antigos) intactos.
// ---------------------------------------------------------------------
test('F6 real: remove apenas lid_pn_map órfão e preserva LIDs válidos', () => {
    seedScenario();
    const report = runDirectoryCleanup(db, { now: NOW });
    assert.equal(report.orphanLidMappings.count, 1);
    assert.equal(report.orphanLidMappings.changes, 1);

    const leds = db.prepare(`SELECT lid, phone_e164 FROM lid_pn_map ORDER BY lid`).all();
    assert.deepEqual(leds.map((r) => r.lid), ['101@lid', '202@lid'], 'órfão removido; válidos intactos');
    assert.deepEqual(orphanMappings(), []);
    // LIDs válidos continuam resolvendo o telefone.
    assert.equal(globalDirectory.resolvePhoneFromLid('101@lid').phone, '5561988887777');
    assert.equal(globalDirectory.resolvePhoneFromLid('202@lid').phone, '5561955554444');
});

// ---------------------------------------------------------------------
// 6. Idempotência e banco vazio.
// ---------------------------------------------------------------------
test('F6 readOnlyDryRun: reporta exatamente sem escrever (cópia descartável)', () => {
    seedScenario();
    const before = counts();
    // Cópia em ARQUIVO temporário (o `VACUUM INTO` de um `:memory:` produz um
    // snapshot vazio); o banco de origem nunca é escrito. `makeTmpDir` registra
    // o diretório para limpeza no `test.after`.
    makeTmpDir('f6-ro-dryrun-');
    let copy = null;
    const FileDatabase = function FileDatabase(copyPath) {
        copy = new BetterSqlite3(copyPath);
        return copy;
    };
    FileDatabase.prototype = BetterSqlite3.prototype;
    assert.equal(typeof ReadOnlyDryRun, 'function');
    const report = ReadOnlyDryRun(db, { now: NOW, Database: FileDatabase });
    assert.equal(report.expiredSessionContacts.count, 2);
    assert.equal(report.stalePushNames.count, 2);
    assert.equal(report.orphanLidMappings.count, 1);
    assert.deepEqual(counts(), before, 'origem intacta');
    assert.ok(copy, 'cópia foi aberta');
    assert.equal(copy.open, false, 'cópia descartada (fechada)');
});

test('F6 idempotência: segunda execução não altera nada', () => {
    seedScenario();
    const first = runDirectoryCleanup(db, { now: NOW });
    const afterFirst = counts();
    const second = runDirectoryCleanup(db, { now: NOW });
    assert.deepEqual(counts(), afterFirst);
    assert.equal(second.expiredSessionContacts.count, 0);
    assert.equal(second.stalePushNames.count, 0);
    assert.equal(second.orphanLidMappings.count, 0);
    assert.equal(first.remaining.identities, afterFirst.identities);
});

test('F6 banco vazio: zero em todas as etapas sem erro', () => {
    const report = runDirectoryCleanup(db, { now: NOW });
    assert.deepEqual(report.expiredSessionContacts, { count: 0, changes: 0 });
    assert.deepEqual(report.staleIdentities, { count: 0, changes: 0 });
    assert.deepEqual(report.remaining, { identities: 0, lidPnMap: 0, sessionContacts: 0 });
});

// ---------------------------------------------------------------------
// 7. Script CLI real sobre banco SQLite temporário (dry-run + real).
// ---------------------------------------------------------------------
function buildTempDatabase() {
    const dir = makeTmpDir('f6-cleanup-');
    const dbPath = path.join(dir, 'global_directory.db');
    const disk = new BetterSqlite3(dbPath);
    applySchema(disk);
    disk.prepare(
        `INSERT INTO identities (phone_e164, phone_last8, jid, lid, push_name, updated_at)
         VALUES ('5561988887777', '88887777', '5561988887777@s.whatsapp.net', '101@lid', 'Push Antigo', ?)`
    ).run(Date.now() - NINETY_DAYS_MS - 24 * 60 * 60 * 1000);
    disk.prepare(
        `INSERT INTO identities (phone_e164, phone_last8, jid, updated_at)
         VALUES ('5561977776666', '77776666', '5561977776666@s.whatsapp.net', ?)`
    ).run(Date.now() - 24 * 60 * 60 * 1000);
    disk.prepare(
        `INSERT INTO session_contacts (session_id, phone_e164, addressbook_name, source_type, updated_at, expires_at)
         VALUES ('session_alpha', '5561988887777', 'Manual', 'manual', ?, NULL)`
    ).run(Date.now() - 24 * 60 * 60 * 1000);
    disk.prepare(
        `INSERT INTO session_contacts (session_id, phone_e164, addressbook_name, source_type, updated_at, expires_at)
         VALUES ('session_beta', '5561977776666', 'Vencido', 'agenda', ?, ?)`
    ).run(RECENT, Date.now() - 1000);
    disk.prepare(
        `INSERT INTO lid_pn_map (lid, phone_e164, jid, updated_at)
         VALUES ('101@lid', '5561988887777', '5561988887777@s.whatsapp.net', ?)`
    ).run(Date.now() - 24 * 60 * 60 * 1000);
    disk.close();
    return { dir, dbPath };
}

function runScript(dbPath, args = []) {
    const script = path.join(__dirname, '..', '..', 'scripts', 'cleanup-global-directory.js');
    return execFileSync(process.execPath, [script, '--db', dbPath, ...args], { encoding: 'utf8' });
}

function readTempDb(dbPath) {
    const disk = new BetterSqlite3(dbPath, { readonly: true });
    try {
        const one = (table) => disk.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get().cnt;
        return {
            identities: one('identities'),
            sessionContacts: one('session_contacts'),
            lidPnMap: one('lid_pn_map'),
            identityRows: disk.prepare(`SELECT phone_e164, lid, push_name FROM identities ORDER BY phone_e164`).all(),
            lidRows: disk.prepare(`SELECT lid, phone_e164 FROM lid_pn_map ORDER BY lid`).all()
        };
    } finally {
        disk.close();
    }
}

test('F6 script CLI --dry-run: reporta contagens e não altera o banco temporário', () => {
    const { dbPath } = buildTempDatabase();
    const before = readTempDb(dbPath);
    const out = runScript(dbPath, ['--dry-run']);

    assert.match(out, /session_contacts vencidos.*: 1/);
    assert.match(out, /push_name antigos limpos.*: 1/);
    assert.match(out, /Modo dry-run/);
    assert.deepEqual(readTempDb(dbPath), before, 'dry-run não altera nada');
});

test('F6 script CLI real: preserva manual, lid e lid_pn_map; remove vencidos', () => {
    const { dbPath } = buildTempDatabase();
    const out = runScript(dbPath);
    assert.match(out, /Limpeza concluida/);

    const after = readTempDb(dbPath);
    assert.equal(after.sessionContacts, 1, 'só o manual permanece (vencido removido)');
    assert.deepEqual(after.lidRows, [{ lid: '101@lid', phone_e164: '5561988887777' }]);
    const manual = after.identityRows.find((r) => r.phone_e164 === '5561988887777');
    assert.equal(manual.lid, '101@lid', 'LID preservado');
    assert.equal(manual.push_name, null, 'push_name antigo limpo');
    assert.ok(after.identityRows.find((r) => r.phone_e164 === '5561977776666'), 'identity recente preservada');
});

test('F6 script CLI: banco inexistente falha sem criar arquivo (modo readonly)', () => {
    const dir = makeTmpDir('f6-missing-');
    const dbPath = path.join(dir, 'nao-existe.db');
    assert.throws(() => runScript(dbPath, ['--dry-run']));
    assert.equal(fs.existsSync(dbPath), false);
});
