'use strict';

/**
 * Testes temáticos da Fase 2 — schema-isolamento.
 *
 * Isolamento TOTAL: todos os bancos são SQLite em memória (`:memory:`) ou
 * arquivos em `os.tmpdir()` (removidos no `after`). Nenhum acesso ao
 * `global_directory.db` real — `src/globalDirectory.js` NÃO é carregado.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const Database = require('better-sqlite3');
const gdSchema = require('../../src/globalDirectorySchema');
const { applyStandardPragmas } = require('../../src/utils/sqlite');

const tmpDirs = [];

function newDb() {
    return new Database(':memory:');
}

function columns(db, table) {
    return db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
}

function insertLid(db, { lid, phone, jid, last8 }) {
    db.prepare(
        `INSERT INTO lid_pn_map (lid, phone_e164, jid, phone_last8, updated_at)
         VALUES (?, ?, ?, ?, ?)`
    ).run(lid, phone, jid, last8, Date.now());
}

function insertIdentity(db, values) {
    const cols = columns(db, 'identities');
    const payload = {
        phone_e164: values.phone_e164,
        phone_last8: values.phone_last8 ?? null,
        jid: values.jid ?? null,
        lid: values.lid ?? null,
        crm_name: values.crm_name ?? null,
        crm_context: values.crm_context ?? null,
        addressbook_name: values.addressbook_name ?? null,
        verified_name: values.verified_name ?? null,
        push_name: values.push_name ?? null,
        vcard_name: values.vcard_name ?? null,
        is_business: values.is_business ?? 0,
        updated_at: values.updated_at ?? Date.now(),
        source_session: values.source_session ?? null,
        source_type: values.source_type ?? null,
        expires_at: values.expires_at ?? null
    };
    const keys = cols.filter((col) => col in payload);
    db.prepare(
        `INSERT INTO identities (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`
    ).run(...keys.map((key) => payload[key]));
}

test.after(() => {
    for (const dir of tmpDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    }
});

// ---------------------------------------------------------------------
// 1. Schema em banco limpo.
// ---------------------------------------------------------------------
test('F2 schema: banco limpo cria session_contacts com CHECK, PK e FK', () => {
    const db = newDb();
    gdSchema.applySchema(db);

    const cols = columns(db, 'session_contacts');
    for (const col of [
        'session_id',
        'phone_e164',
        'addressbook_name',
        'crm_name',
        'crm_context',
        'source_type',
        'sync_batch_id',
        'updated_at',
        'expires_at'
    ]) {
        assert.ok(cols.includes(col), `coluna ${col} deve existir`);
    }

    const notNull = Object.fromEntries(
        db.prepare(`PRAGMA table_info(session_contacts)`).all().map((row) => [row.name, row.notnull])
    );
    assert.equal(notNull.session_id, 1);
    assert.equal(notNull.phone_e164, 1);
    assert.equal(notNull.source_type, 1);
    assert.equal(notNull.updated_at, 1);

    const pk = db.prepare(`PRAGMA table_info(session_contacts)`).all()
        .filter((row) => row.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((row) => row.name);
    assert.deepEqual(pk, ['session_id', 'phone_e164']);

    const fks = db.prepare(`PRAGMA foreign_key_list(session_contacts)`).all();
    assert.equal(fks.length, 1);
    assert.equal(fks[0].table, 'identities');
    assert.equal(fks[0].from, 'phone_e164');
    assert.equal(fks[0].to, 'phone_e164');
    assert.equal(String(fks[0].on_delete).toUpperCase(), 'CASCADE');

    const indexes = gdSchema.listIndexNames(db, 'session_contacts');
    assert.ok(indexes.includes('idx_session_contacts_expires'));
    assert.ok(indexes.includes('idx_session_contacts_batch'));

    // Índice parcial: só linhas com expires_at.
    const expiresSql = db
        .prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_session_contacts_expires'`)
        .get().sql;
    assert.match(expiresSql, /WHERE expires_at IS NOT NULL/i);

    db.close();
});

test('F2 schema: lid_pn_map ganha br_ddd_last8 e idx_lid_pn_br_key', () => {
    const db = newDb();
    gdSchema.applySchema(db);

    assert.ok(columns(db, 'lid_pn_map').includes('br_ddd_last8'));
    assert.ok(gdSchema.listIndexNames(db, 'lid_pn_map').includes('idx_lid_pn_br_key'));
    const entry = gdSchema.INDEXES.find((idx) => idx.name === 'idx_lid_pn_br_key');
    assert.ok(entry, 'INDEXES deve conter idx_lid_pn_br_key');
    assert.equal(entry.table, 'lid_pn_map');

    db.close();
});

test('F2 schema: source_type inválido é rejeitado pelo CHECK', () => {
    const db = newDb();
    gdSchema.applySchema(db);
    insertIdentity(db, { phone_e164: '5561999998888' });

    assert.throws(
        () => db.prepare(
            `INSERT INTO session_contacts (session_id, phone_e164, source_type, updated_at)
             VALUES ('session_alpha', '5561999998888', 'invalido', ?)`
        ).run(Date.now()),
        /CHECK constraint failed/
    );
    db.close();
});

test('F2 schema: sync_batch_id aceita UUID e nulo', () => {
    const db = newDb();
    gdSchema.applySchema(db);
    insertIdentity(db, { phone_e164: '5561988887777' });

    const batch = randomUUID();
    db.prepare(
        `INSERT INTO session_contacts (session_id, phone_e164, source_type, sync_batch_id, updated_at)
         VALUES ('session_alpha', '5561988887777', 'agenda', ?, ?)`
    ).run(batch, Date.now());
    const row = db.prepare(`SELECT sync_batch_id FROM session_contacts`).get();
    assert.equal(row.sync_batch_id, batch);
    assert.match(row.sync_batch_id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

    db.prepare(
        `INSERT INTO session_contacts (session_id, phone_e164, source_type, sync_batch_id, updated_at)
         VALUES ('session_alpha', '5561988887777', 'manual', NULL, ?)
         ON CONFLICT (session_id, phone_e164) DO UPDATE SET sync_batch_id = excluded.sync_batch_id`
    ).run(Date.now());
    assert.equal(db.prepare(`SELECT sync_batch_id FROM session_contacts`).get().sync_batch_id, null);

    db.close();
});

// ---------------------------------------------------------------------
// 2. Integridade referencial / ON DELETE CASCADE.
// ---------------------------------------------------------------------
test('F2 FK: session_contacts sem identity é rejeitado com foreign_keys ON', () => {
    const db = newDb();
    gdSchema.applySchema(db);
    assert.equal(db.pragma('foreign_keys', { simple: true }), 1);

    assert.throws(
        () => db.prepare(
            `INSERT INTO session_contacts (session_id, phone_e164, source_type, updated_at)
             VALUES ('session_alpha', '5561900000000', 'manual', ?)`
        ).run(Date.now()),
        /FOREIGN KEY constraint failed/
    );
    db.close();
});

test('F2 FK: apagar identity remove session_contacts em cascata (sem tocar em outras)', () => {
    const db = newDb();
    gdSchema.applySchema(db);
    insertIdentity(db, { phone_e164: '5561999998888' });
    insertIdentity(db, { phone_e164: '5561988887777' });
    for (const phone of ['5561999998888', '5561988887777']) {
        for (const session of ['session_alpha', 'session_beta']) {
            db.prepare(
                `INSERT INTO session_contacts (session_id, phone_e164, source_type, updated_at)
                 VALUES (?, ?, 'manual', ?)`
            ).run(session, phone, Date.now());
        }
    }
    assert.equal(db.prepare(`SELECT COUNT(*) AS cnt FROM session_contacts`).get().cnt, 4);

    db.prepare(`DELETE FROM identities WHERE phone_e164 = ?`).run('5561999998888');
    const remaining = db.prepare(`SELECT session_id, phone_e164 FROM session_contacts`).all();
    assert.equal(remaining.length, 2);
    assert.ok(remaining.every((row) => row.phone_e164 === '5561988887777'));
    db.close();
});

test('F2 FK: apagar identity remove lid_pn_map do mesmo telefone (FK em lid_pn_map)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f2-fk-'));
    tmpDirs.push(dir);
    const db = new Database(path.join(dir, 'global_directory.db'));
    applyStandardPragmas(db);
    gdSchema.applySchema(db);
    assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
    assert.equal((db.pragma('journal_mode', { simple: true }) || '').toLowerCase(), 'wal');

    const fks = db.prepare(`PRAGMA foreign_key_list(lid_pn_map)`).all();
    assert.equal(fks.length, 1, 'lid_pn_map deve ter FK para identities');
    assert.equal(fks[0].table, 'identities');
    assert.equal(fks[0].from, 'phone_e164');
    assert.equal(String(fks[0].on_delete).toUpperCase(), 'CASCADE');

    insertIdentity(db, { phone_e164: '5511999998888' });
    insertLid(db, {
        lid: '111222333444555@lid',
        phone: '5511999998888',
        jid: '5511999998888@s.whatsapp.net',
        last8: '99998888'
    });
    assert.equal(db.prepare(`SELECT COUNT(*) AS cnt FROM lid_pn_map`).get().cnt, 1);

    db.prepare(`DELETE FROM identities WHERE phone_e164 = ?`).run('5511999998888');
    assert.equal(db.prepare(`SELECT COUNT(*) AS cnt FROM lid_pn_map`).get().cnt, 0);
    db.close();
});

// ---------------------------------------------------------------------
// 3. Backfill de br_ddd_last8.
// ---------------------------------------------------------------------
test('F2 br_ddd_last8: backfill preenche legados sem colidir DDD 61 vs DDD 11', () => {
    const db = newDb();
    // Simula banco legado (P2-2): só phone_last8, sem a coluna nova.
    db.exec(`
        CREATE TABLE identities (
            phone_e164 TEXT PRIMARY KEY,
            phone_last8 TEXT,
            lid TEXT,
            crm_name TEXT,
            crm_context TEXT,
            addressbook_name TEXT,
            verified_name TEXT,
            push_name TEXT,
            vcard_name TEXT,
            is_business INTEGER DEFAULT 0,
            updated_at INTEGER,
            source_session TEXT,
            source_type TEXT
        );
        CREATE TABLE lid_pn_map (
            lid TEXT PRIMARY KEY,
            phone_e164 TEXT NOT NULL,
            jid TEXT NOT NULL,
            phone_last8 TEXT,
            updated_at INTEGER
        );
    `);
    insertLid(db, {
        lid: '196199999888@lid',
        phone: '5561999998888',
        jid: '5561999998888@s.whatsapp.net',
        last8: '99998888'
    });
    insertLid(db, {
        lid: '191199999888@lid',
        phone: '5511999998888',
        jid: '5511999998888@s.whatsapp.net',
        last8: '99998888'
    });
    insertLid(db, {
        lid: '14155550000@lid',
        phone: '14155552671',
        jid: '14155552671@s.whatsapp.net',
        last8: '5552671'
    });

    gdSchema.applySchema(db);

    const rows = db.prepare(`SELECT lid, br_ddd_last8 FROM lid_pn_map ORDER BY lid`).all();
    const byLid = Object.fromEntries(rows.map((row) => [row.lid, row.br_ddd_last8]));
    assert.equal(byLid['196199999888@lid'], '6199998888');
    assert.equal(byLid['191199999888@lid'], '1199998888');
    assert.equal(byLid['14155550000@lid'], null, 'não-BR continua sem chave');
    // O campo antigo é preservado.
    const legacy = db.prepare(`SELECT phone_last8 FROM lid_pn_map WHERE lid = ?`).get('196199999888@lid');
    assert.equal(legacy.phone_last8, '99998888');

    // Índice realmente indexa a chave BR.
    const plan = gdSchema
        .explainQueryPlan(db, `SELECT lid FROM lid_pn_map WHERE br_ddd_last8 = ?`, ['6199998888'])
        .map((row) => gdSchema.readQueryPlanNode(row.detail));
    assert.ok(plan.some((d) => d.includes('IDX_LID_PN_BR_KEY')), plan.join(' | '));

    db.close();
});

// ---------------------------------------------------------------------
// 4. Migração idempotente de legados P3-3.
// ---------------------------------------------------------------------
test('F2 migração: legado P3-3 copia nomes para session_contacts preservando LIDs', () => {
    const db = newDb();
    gdSchema.applySchema(db);

    insertIdentity(db, {
        phone_e164: '5561999998888',
        lid: '196199999888@lid',
        jid: '5561999998888@s.whatsapp.net',
        push_name: 'Fulano Push',
        verified_name: 'Fulano Verificado',
        addressbook_name: 'Fulano da Agenda',
        source_session: 'session_alpha',
        source_type: 'agenda',
        updated_at: 1700000000000
    });
    insertIdentity(db, {
        phone_e164: '5561988887777',
        lid: '191198888777@lid',
        push_name: 'Beltrano Push',
        crm_name: 'Beltrano CRM',
        crm_context: '{"origem":"crm"}',
        source_session: 'session_beta',
        source_type: 'crm',
        updated_at: 1700000001000,
        expires_at: 1900000000000
    });
    // Sem nomes privados: não deve ser migrado.
    insertIdentity(db, {
        phone_e164: '5561977776666',
        lid: '191197777666@lid',
        push_name: 'Sem Nome Privado',
        source_session: 'session_alpha',
        updated_at: 1700000002000
    });
    // Sem source_session: não migra.
    insertIdentity(db, {
        phone_e164: '5511966665555',
        addressbook_name: 'Orfao',
        updated_at: 1700000003000
    });

    gdSchema.applySchema(db);

    const rows = db.prepare(
        `SELECT session_id, phone_e164, addressbook_name, crm_name, crm_context, source_type, sync_batch_id, expires_at
         FROM session_contacts ORDER BY phone_e164`
    ).all();
    assert.equal(rows.length, 2);

    const session_alpha = rows.find((row) => row.session_id === 'session_alpha');
    assert.equal(session_alpha.phone_e164, '5561999998888');
    assert.equal(session_alpha.addressbook_name, 'Fulano da Agenda');
    assert.equal(session_alpha.source_type, 'agenda');
    assert.equal(session_alpha.sync_batch_id, null);

    const session_beta = rows.find((row) => row.session_id === 'session_beta');
    assert.equal(session_beta.crm_name, 'Beltrano CRM');
    assert.equal(session_beta.crm_context, '{"origem":"crm"}');
    assert.equal(session_beta.source_type, 'crm');
    assert.equal(session_beta.expires_at, 1900000000000);

    // Nada foi apagado de identities (lid/push_name/verified_name intactos).
    const identity = db.prepare(`SELECT lid, push_name, verified_name FROM identities WHERE phone_e164 = ?`)
        .get('5561999998888');
    assert.equal(identity.lid, '196199999888@lid');
    assert.equal(identity.push_name, 'Fulano Push');
    assert.equal(identity.verified_name, 'Fulano Verificado');
    assert.equal(db.prepare(`SELECT COUNT(*) AS cnt FROM identities`).get().cnt, 4);

    db.close();
});

test('F2 migração: applySchema repetido é idempotente e não sobrescreve dados novos', () => {
    const db = newDb();
    gdSchema.applySchema(db);
    insertIdentity(db, {
        phone_e164: '5561999998888',
        lid: '196199999888@lid',
        addressbook_name: 'Legado Agenda',
        source_session: 'session_alpha',
        source_type: 'agenda',
        updated_at: 1700000000000
    });
    gdSchema.applySchema(db);

    // Camada nova grava um nome manual mais recente na mesma chave.
    db.prepare(
        `UPDATE session_contacts
         SET addressbook_name = ?, source_type = 'manual', updated_at = ?
         WHERE session_id = 'session_alpha' AND phone_e164 = '5561999998888'`
    ).run('Nome Manual Novo', Date.now());

    for (let i = 0; i < 3; i++) gdSchema.applySchema(db);

    const rows = db.prepare(`SELECT * FROM session_contacts`).all();
    assert.equal(rows.length, 1, 'sem duplicação');
    assert.equal(rows[0].addressbook_name, 'Nome Manual Novo');
    assert.equal(rows[0].source_type, 'manual');
    assert.equal(db.prepare(`SELECT lid FROM identities WHERE phone_e164 = ?`).get('5561999998888').lid, '196199999888@lid');

    // Contagens de índices estáveis.
    const before = gdSchema.listIndexNames(db, 'lid_pn_map').sort();
    gdSchema.applySchema(db);
    assert.deepEqual(gdSchema.listIndexNames(db, 'lid_pn_map').sort(), before);

    db.close();
});

test('F2 migração: source_type legado desconhecido é derivado dos campos preenchidos', () => {
    const db = newDb();
    gdSchema.applySchema(db);
    insertIdentity(db, {
        phone_e164: '5561999998888',
        crm_name: 'Apenas CRM',
        source_session: 'session_beta',
        source_type: 'message',
        updated_at: 1700000000000
    });
    insertIdentity(db, {
        phone_e164: '5561988887777',
        addressbook_name: 'Apenas Agenda',
        source_session: 'session_beta',
        source_type: null,
        updated_at: 1700000000000
    });
    gdSchema.applySchema(db);

    const rows = db.prepare(`SELECT phone_e164, source_type FROM session_contacts ORDER BY phone_e164`).all();
    assert.deepEqual(rows, [
        { phone_e164: '5561988887777', source_type: 'agenda' },
        { phone_e164: '5561999998888', source_type: 'crm' }
    ]);
    db.close();
});
