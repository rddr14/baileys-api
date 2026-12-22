'use strict';

/**
 * Higiene de conexões SQLite (P1-1).
 *
 * - `applyStandardPragmas(db)`: WAL + synchronous NORMAL + busy_timeout (5s)
 *   + foreign_keys ON (P2 — schema-isolamento).
 * - `checkpointAndClose(db)`: `wal_checkpoint(TRUNCATE)` seguido de `close()`,
 *   tolerando bancos já fechados ou erros de I/O (nunca lança).
 *
 * Sem dependências internas — `better-sqlite3` é recebido pelo chamador.
 */

const BUSY_TIMEOUT_MS = 5000;

function isDbOpen(db) {
    return Boolean(db && db.open !== false);
}

/**
 * Aplica os pragmas padrão de robustez. Retorna false (sem lançar) se o banco
 * já estiver fechado ou o pragma falhar (ex.: banco em memória sem WAL).
 * @returns {boolean} true se `journal_mode = wal` foi efetivado.
 */
function applyStandardPragmas(db, { busyTimeoutMs = BUSY_TIMEOUT_MS } = {}) {
    if (!isDbOpen(db) || typeof db.pragma !== 'function') return false;

    // P2 (schema-isolamento): integridade referencial (session_contacts ->
    // identities com ON DELETE CASCADE). O SQLite aplica por conexão.
    try {
        db.pragma('foreign_keys = ON');
    } catch (_) {}

    try {
        db.pragma(`busy_timeout = ${Number(busyTimeoutMs) || BUSY_TIMEOUT_MS}`);
    } catch (_) {}

    let walEnabled = false;
    try {
        const result = db.pragma('journal_mode = WAL');
        const mode = Array.isArray(result) ? result[0]?.journal_mode : result?.journal_mode;
        walEnabled = String(mode || '').toLowerCase() === 'wal';
    } catch (_) {}

    try {
        db.pragma('synchronous = NORMAL');
    } catch (_) {}

    return walEnabled;
}

/**
 * Executa `wal_checkpoint(TRUNCATE)` e fecha a conexão com tolerância a erros.
 * Seguro para chamar múltiplas vezes (segunda chamada é no-op com banco fechado).
 * @returns {boolean} true se a conexão foi efetivamente fechada por esta chamada.
 */
function checkpointAndClose(db) {
    if (!isDbOpen(db)) return false;

    try {
        db.pragma('wal_checkpoint(TRUNCATE)');
    } catch (_) {}

    try {
        db.close();
        return true;
    } catch (_) {
        return false;
    }
}

module.exports = {
    BUSY_TIMEOUT_MS,
    isDbOpen,
    applyStandardPragmas,
    checkpointAndClose
};
