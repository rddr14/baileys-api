'use strict';

/**
 * Esquema, migração e higiene de índices do diretório global.
 *
 * Responsabilidades:
 * - `applySchema(db)`: cria tabelas/índices IDEMPOTENTES.
 * - `migrate(db)`: adiciona a coluna `phone_last8` em `lid_pn_map` (P2-2) e a
 *   preenche para linhas legadas; cria o índice correspondente. Tudo dentro de
 *   uma transação — reinícios concorrentes não perdem dados.
 * - P2 (schema-isolamento): tabela `session_contacts` (nomes privados por
 *   sessão) com integridade referencial em `identities`, coluna
 *   `br_ddd_last8` em `lid_pn_map` (backfill via `extractBrDddLast8`) e
 *   migração idempotente de registros legados P3-3 (que não podem ser
 *   representados por chave primária sem derrubar a tabela referenciada).
 * - `INDEXES`: lista canônica usada pelos testes.
 * - `explainQueryPlan`/`readQueryPlanNode`: sane `EXPLAIN QUERY PLAN` (temporário).
 *
 * Sem dependências internas além de `directoryPhone` (módulo puro).
 */

const { extractBrDddLast8 } = require('./directoryPhone');

// Índices cujo uso é validado pelo teste de P2-2 (consulta não deve fazer
// `SCAN TABLE`). Consultas de agregação/LIKE continuam com scan por natureza.
const INDEXES = [
    { name: 'idx_identities_last8', table: 'identities', columns: ['phone_last8'] },
    { name: 'idx_identities_lid', table: 'identities', columns: ['lid'] },
    { name: 'idx_lid_pn_map_phone', table: 'lid_pn_map', columns: ['phone_e164'] },
    // P2-2: acelera a busca fuzzy por último-8 dígitos (antes: table scan).
    { name: 'idx_lid_pn_map_last8', table: 'lid_pn_map', columns: ['phone_last8'] },
    // P2 (schema-isolamento): chave DDD+últimos-8 (sem colisão entre DDDs).
    { name: 'idx_lid_pn_br_key', table: 'lid_pn_map', columns: ['br_ddd_last8'] }
];

const SESSION_SOURCE_TYPES = ['agenda', 'vcard', 'crm', 'manual'];

const SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS identities (
        phone_e164 TEXT PRIMARY KEY,
        phone_last8 TEXT,
        jid TEXT,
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
        source_type TEXT,
        expires_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_identities_last8 ON identities(phone_last8);
    CREATE INDEX IF NOT EXISTS idx_identities_lid ON identities(lid);

    CREATE TABLE IF NOT EXISTS lid_pn_map (
        lid TEXT PRIMARY KEY,
        phone_e164 TEXT NOT NULL,
        jid TEXT NOT NULL,
        phone_last8 TEXT,
        updated_at INTEGER,
        FOREIGN KEY (phone_e164) REFERENCES identities(phone_e164) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_lid_pn_map_phone ON lid_pn_map(phone_e164);
`;

// P2 (schema-isolamento): nomes privados por sessão. Fatos globais da conta
// continuam em `identities` (lid/push_name/verified_name/is_business).
// Executado SEPARADAMENTE do SCHEMA_SQL porque comentários `--` dentro de um
// `exec` multi-statement podem engolir o statement seguinte.
const SESSION_SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS session_contacts (
        session_id TEXT NOT NULL,
        phone_e164 TEXT NOT NULL,
        addressbook_name TEXT,
        crm_name TEXT,
        crm_context TEXT,
        source_type TEXT NOT NULL CHECK (source_type IN ('agenda','vcard','crm','manual')),
        sync_batch_id TEXT,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER,
        PRIMARY KEY (session_id, phone_e164),
        FOREIGN KEY (phone_e164) REFERENCES identities(phone_e164) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_session_contacts_expires
        ON session_contacts(expires_at) WHERE expires_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_session_contacts_batch
        ON session_contacts(session_id, source_type, sync_batch_id);
`;

function columnExists(db, table, column) {
    return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
}

/** Garante a integridade referencial da conexão (melhor esforço, nunca lança). */
function enableForeignKeys(db) {
    try {
        db.pragma('foreign_keys = ON');
    } catch (_) {}
    const result = db.pragma('foreign_keys', { simple: true });
    return result === 1 || result === true;
}

/**
 * Cria/garante o esquema base + migrações incrementais.
 * Idempotente e concorrente-seguro (uma transação imediata).
 */
function applySchema(db) {
    enableForeignKeys(db);
    db.exec(SCHEMA_SQL);
    db.exec(SESSION_SCHEMA_SQL);

    const tx = db.transaction(() => {
        if (!columnExists(db, 'lid_pn_map', 'phone_last8')) {
            db.exec('ALTER TABLE lid_pn_map ADD COLUMN phone_last8 TEXT');
        }
        // Preenche apenas as linhas legadas com `phone_last8` nulo (uma vez).
        db.exec(`
            UPDATE lid_pn_map
            SET phone_last8 = substr(phone_e164, -8)
            WHERE phone_last8 IS NULL AND phone_e164 IS NOT NULL
        `);
        db.exec('CREATE INDEX IF NOT EXISTS idx_lid_pn_map_last8 ON lid_pn_map(phone_last8)');

        // P2: chave BR estável (DDD + últimos 8) em lid_pn_map.
        if (!columnExists(db, 'lid_pn_map', 'br_ddd_last8')) {
            db.exec('ALTER TABLE lid_pn_map ADD COLUMN br_ddd_last8 TEXT');
        }
        backfillBrDddLast8(db);
        db.exec('CREATE INDEX IF NOT EXISTS idx_lid_pn_br_key ON lid_pn_map(br_ddd_last8)');

        // Migracao: colunas de rastreamento de origem e expiracao (TTL) em identities.
        if (!columnExists(db, 'identities', 'source_session')) {
            db.exec('ALTER TABLE identities ADD COLUMN source_session TEXT');
        }
        if (!columnExists(db, 'identities', 'source_type')) {
            db.exec('ALTER TABLE identities ADD COLUMN source_type TEXT');
        }
        if (!columnExists(db, 'identities', 'expires_at')) {
            db.exec('ALTER TABLE identities ADD COLUMN expires_at INTEGER');
        }
        db.exec('CREATE INDEX IF NOT EXISTS idx_identities_expires ON identities(expires_at)');

        // P2: migração idempotente de nomes privados legados (P3-3).
        migrateLegacySessionContacts(db);
    });
    tx.immediate();
}

/**
 * Preenche `br_ddd_last8` das linhas nulas, preservando o valor antigo apenas
 * no próprio campo (nunca sobrescreve a coluna com `NULL`).
 */
function backfillBrDddLast8(db) {
    const rows = db
        .prepare(`SELECT lid, phone_e164 FROM lid_pn_map WHERE br_ddd_last8 IS NULL AND phone_e164 IS NOT NULL`)
        .all();
    if (!rows.length) return 0;
    const update = db.prepare(`UPDATE lid_pn_map SET br_ddd_last8 = ? WHERE lid = ?`);
    let updated = 0;
    for (const row of rows) {
        const key = extractBrDddLast8(row.phone_e164);
        if (!key) continue;
        update.run(key, row.lid);
        updated++;
    }
    return updated;
}

/**
 * Copia nomes privados persistidos por sessão em `identities` (P3-3) para
 * `session_contacts`, sem nunca apagar `lid`, `push_name` ou `verified_name`.
 * `INSERT OR IGNORE` mantém a idempotência (dados de `session_contacts` já
 * gravados pela camada nova têm precedência sobre o espelho legado).
 *
 * @returns {{migrated:number, unmigrated:number}} contagens do espelho legado.
 */
function migrateLegacySessionContacts(db) {
    const legacyRows = db
        .prepare(
            `SELECT phone_e164, source_session, addressbook_name, crm_name, crm_context,
                    source_type, updated_at, expires_at
             FROM identities
             WHERE source_session IS NOT NULL
               AND ((addressbook_name IS NOT NULL AND addressbook_name != '')
                 OR (crm_name IS NOT NULL AND crm_name != ''))
             ORDER BY phone_e164`
        )
        .all();
    if (!legacyRows.length) return { migrated: 0, unmigrated: 0 };

    const insert = db.prepare(`
        INSERT OR IGNORE INTO session_contacts (
            session_id, phone_e164, addressbook_name, crm_name, crm_context,
            source_type, sync_batch_id, updated_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)
    `);

    let migrated = 0;
    let unmigrated = 0;
    for (const row of legacyRows) {
        const sourceType = normalizeLegacySourceType(row.source_type, row);
        if (!sourceType) {
            unmigrated++;
            continue;
        }
        insert.run(
            String(row.source_session),
            row.phone_e164,
            row.addressbook_name || null,
            row.crm_name || null,
            row.crm_context || null,
            sourceType,
            Number.isFinite(row.updated_at) ? row.updated_at : Date.now(),
            row.expires_at === undefined ? null : row.expires_at
        );
        migrated++;
    }
    return { migrated, unmigrated };
}

/** Mapeia `source_type` legado para os valores aceitos por `session_contacts`. */
function normalizeLegacySourceType(sourceType, row = {}) {
    const value = typeof sourceType === 'string' ? sourceType.trim().toLowerCase() : '';
    if (SESSION_SOURCE_TYPES.includes(value)) return value;
    if (row.crm_name) return 'crm';
    if (row.addressbook_name) return 'agenda';
    return null;
}

/**
 * Executa `EXPLAIN QUERY PLAN` e devolve as linhas do plano.
 * @returns {Array<{ id:number, parent:number, notused:number, detail:string }>}
 */
function explainQueryPlan(db, sql, params = []) {
    return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params);
}

/** Normaliza a string de plano em maiúsculas. */
function readQueryPlanNode(detail) {
    return String(detail || '').toUpperCase();
}

/** Nomes de índices da tabela (`PRAGMA index_list`). */
function listIndexNames(db, table) {
    return db.prepare(`PRAGMA index_list(${table})`).all().map((row) => row.name);
}

module.exports = {
    INDEXES,
    SCHEMA_SQL,
    SESSION_SCHEMA_SQL,
    SESSION_SOURCE_TYPES,
    applySchema,
    enableForeignKeys,
    backfillBrDddLast8,
    migrateLegacySessionContacts,
    explainQueryPlan,
    readQueryPlanNode,
    listIndexNames
};
