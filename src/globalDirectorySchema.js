'use strict';

/**
 * Esquema, migração e higiene de índices do diretório global (fase P2-2).
 *
 * Extraído de `src/globalDirectory.js` (exceção autorizada a >350 linhas) para
 * manter o arquivo principal enxuto e testável. Responsabilidades:
 * - `applySchema(db)`: cria tabelas/índices IDEMPOTENTES.
 * - `migrate(db)`: adiciona a coluna `phone_last8` em `lid_pn_map` (P2-2) e a
 *   preenche para linhas legadas; cria o índice correspondente. Tudo dentro de
 *   uma transação — reinícios concorrentes não perdem dados.
 * - `INDEXES`: lista canônica usada pelos testes.
 * - `explainQueryPlan`/`readQueryPlanNode`: sane `EXPLAIN QUERY PLAN` (temporário).
 *
 * Sem dependências internas. `better-sqlite3` é recebido pelo chamador.
 */

// Índices cujo uso é validado pelo teste de P2-2 (consulta não deve fazer
// `SCAN TABLE`). Consultas de agregação/LIKE continuam com scan por natureza.
const INDEXES = [
    { name: 'idx_identities_last8', table: 'identities', columns: ['phone_last8'] },
    { name: 'idx_identities_lid', table: 'identities', columns: ['lid'] },
    { name: 'idx_lid_pn_map_phone', table: 'lid_pn_map', columns: ['phone_e164'] },
    // P2-2: acelera a busca fuzzy por último-8 dígitos (antes: table scan).
    { name: 'idx_lid_pn_map_last8', table: 'lid_pn_map', columns: ['phone_last8'] }
];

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
        updated_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_identities_last8 ON identities(phone_last8);
    CREATE INDEX IF NOT EXISTS idx_identities_lid ON identities(lid);

    CREATE TABLE IF NOT EXISTS lid_pn_map (
        lid TEXT PRIMARY KEY,
        phone_e164 TEXT NOT NULL,
        jid TEXT NOT NULL,
        phone_last8 TEXT,
        updated_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_lid_pn_map_phone ON lid_pn_map(phone_e164);
`;

function columnExists(db, table, column) {
    return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
}

/**
 * Cria/garante o esquema base + migração de `phone_last8` em `lid_pn_map`.
 * Idempotente e concorrente-seguro (uma transação imediata).
 */
function applySchema(db) {
    db.exec(SCHEMA_SQL);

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
    });
    tx.immediate();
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
    applySchema,
    explainQueryPlan,
    readQueryPlanNode,
    listIndexNames
};
