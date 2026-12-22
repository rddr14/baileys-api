'use strict';

/**
 * Limpeza segura do diretório global (fase 6 — limpeza-segura).
 *
 * Regras CENTRAIS: o script de limpeza NUNCA destrói evidências de LID.
 * - `session_contacts`: remove apenas linhas VENCIDAS
 *   (`expires_at IS NOT NULL AND expires_at <= now`). `manual`/`crm`
 *   (`expires_at = NULL`) nunca são removidos por TTL.
 * - `identities.push_name`: limpo (`NULL`) quando antigo (> 90 dias), SEM
 *   deletar a linha nem perder `lid`/`verified_name`.
 * - `identities`: remove a linha apenas quando NÃO possui `lid`, NEM
 *   `verified_name`, NEM `session_contacts` associados e está inativa há mais
 *   de 90 dias (`updated_at < cutoff`, nulo tratado como inativo).
 * - `lid_pn_map`: só remove mapeamentos órfãos (sem identidade correspondente).
 *
 * Módulo sem efeitos colaterais de boot: recebe a conexão e o relógio
 * (`now`) por injeção — o script de CLI e os testes compartilham a MESMA
 * implementação. `dryRun` calcula as contagens exatas sem alterar o banco
 * (transação revertida). `readOnlyDryRun` copia via `VACUUM INTO` para um
 * arquivo temporário (a origem nunca é escrita).
 *
 * Sem dependências internas além de `utils/sqlite` (checkpoint) — evita ciclos.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { checkpointAndClose } = require('./utils/sqlite');

const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;

// `updated_at` nulo é tratado como inativo (linha legada sem timestamp).
const HAS_LID = `lid IS NOT NULL AND lid != ''`;
const HAS_VERIFIED = `verified_name IS NOT NULL AND verified_name != ''`;

const EXPIRED_SESSION_SQL = `expires_at IS NOT NULL AND expires_at <= ?`;
const STALE_PUSH_SQL = `push_name IS NOT NULL AND push_name != '' AND updated_at < ?`;
const STALE_IDENTITY_SQL = `(updated_at IS NULL OR updated_at < ?)
    AND NOT (${HAS_LID})
    AND NOT (${HAS_VERIFIED})
    AND NOT EXISTS (SELECT 1 FROM session_contacts sc WHERE sc.phone_e164 = identities.phone_e164)`;
// Mapeamento sem identidade correspondente. `NOT EXISTS` (em vez de
// `NOT IN`) é imune a NULL e não depende do plano de consulta.
const ORPHAN_LID_SQL = `NOT EXISTS (
    SELECT 1 FROM identities i WHERE i.phone_e164 = lid_pn_map.phone_e164
)`;

function positiveInt(value) {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

/** Executa `fn` numa transação e reverte ao final (modo dry-run). */
function rollbackTransaction(db, fn) {
    db.exec('BEGIN');
    let result;
    try {
        result = fn();
    } finally {
        if (db.inTransaction !== false) db.exec('ROLLBACK');
    }
    return result;
}

/** Contagens observáveis do banco (estado atual). */
function countsSnapshot(db) {
    const total = (table) => db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get().cnt;
    return {
        identities: total('identities'),
        lidPnMap: total('lid_pn_map'),
        sessionContacts: total('session_contacts')
    };
}

/**
 * Plano EXATO de cada etapa, calculado ANTES de qualquer escrita. As etapas se
 * sobrepõem (limpar `push_name` pode tornar uma linha elegível à deleção), então
 * cada número descreve o estado ORIGINAL — previsível e idêntico no dry-run.
 */
function computePlan(db, now, cutoff) {
    return {
        expiredSessionContacts: db.prepare(
            `SELECT COUNT(*) AS cnt FROM session_contacts WHERE ${EXPIRED_SESSION_SQL}`
        ).get(now).cnt,
        stalePushNames: db.prepare(
            `SELECT COUNT(*) AS cnt FROM identities WHERE ${STALE_PUSH_SQL}`
        ).get(cutoff).cnt,
        staleIdentities: db.prepare(
            `SELECT COUNT(*) AS cnt FROM identities WHERE ${STALE_IDENTITY_SQL}`
        ).get(cutoff).cnt,
        orphanLidMappings: db.prepare(
            `SELECT COUNT(*) AS cnt FROM lid_pn_map WHERE ${ORPHAN_LID_SQL}`
        ).get().cnt
    };
}

/**
 * Executa a limpeza do diretório global.
 *
 * @param {import('better-sqlite3').Database} db conexão aberta.
 * @param {{ dryRun?: boolean, now?: number, log?: Function }} [options]
 * @returns {{
 *   dryRun: boolean,
 *   expiredSessionContacts: {count:number, changes:number},
 *   stalePushNames: {count:number, changes:number},
 *   staleIdentities: {count:number, changes:number},
 *   orphanLidMappings: {count:number, changes:number},
 *   remaining: { identities:number, lidPnMap:number, sessionContacts:number }
 * }}
 */
function runDirectoryCleanup(db, options = {}) {
    const dryRun = Boolean(options.dryRun);
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    const log = typeof options.log === 'function' ? options.log : () => {};
    const cutoff = now - NINETY_DAYS_MS;

    const execute = () => {
        const plan = computePlan(db, now, cutoff);

        // 1. session_contacts vencidos (TTL) — manual/crm (NULL) intactos.
        log(`session_contacts vencidos (TTL): ${plan.expiredSessionContacts}`);
        const expiredChanges = db.prepare(`DELETE FROM session_contacts WHERE ${EXPIRED_SESSION_SQL}`).run(now).changes;

        // 2. push_name antigo (> 90 dias) em identities: NULL, linha preservada.
        log(`identities com push_name antigo (> 90 dias): ${plan.stalePushNames}`);
        const pushChanges = db
            .prepare(`UPDATE identities SET push_name = NULL WHERE ${STALE_PUSH_SQL}`)
            .run(cutoff).changes;

        // 3. identities inativas sem lid/verified_name/session_contacts.
        log(`identities inativas sem lid/verified_name/session_contacts (> 90 dias): ${plan.staleIdentities}`);
        const identityChanges = db
            .prepare(`DELETE FROM identities WHERE ${STALE_IDENTITY_SQL}`)
            .run(cutoff).changes;

        // 4. lid_pn_map órfãos (defensivo; nunca toca em LID válido).
        log(`mapeamentos lid_pn_map orfaos: ${plan.orphanLidMappings}`);
        const lidChanges = db.prepare(`DELETE FROM lid_pn_map WHERE ${ORPHAN_LID_SQL}`).run().changes;

        return {
            dryRun,
            expiredSessionContacts: { count: positiveInt(plan.expiredSessionContacts), changes: positiveInt(expiredChanges) },
            stalePushNames: { count: positiveInt(plan.stalePushNames), changes: positiveInt(pushChanges) },
            staleIdentities: { count: positiveInt(plan.staleIdentities), changes: positiveInt(identityChanges) },
            orphanLidMappings: { count: positiveInt(plan.orphanLidMappings), changes: positiveInt(lidChanges) },
            remaining: countsSnapshot(db)
        };
    };

    if (!dryRun) return execute();

    // Dry-run in-place: a transação inteira é revertida; contagens e `remaining`
    // descrevem o estado ORIGINAL (nunca o pós-mutação).
    const before = countsSnapshot(db);
    const plan = computePlan(db, now, cutoff);
    const executed = rollbackTransaction(db, execute);
    return {
        ...executed,
        expiredSessionContacts: { count: positiveInt(plan.expiredSessionContacts), changes: positiveInt(plan.expiredSessionContacts) },
        stalePushNames: { count: positiveInt(plan.stalePushNames), changes: positiveInt(plan.stalePushNames) },
        staleIdentities: { count: positiveInt(plan.staleIdentities), changes: positiveInt(plan.staleIdentities) },
        orphanLidMappings: { count: positiveInt(plan.orphanLidMappings), changes: positiveInt(plan.orphanLidMappings) },
        remaining: before
    };
}

/**
 * Dry-run 100% somente leitura (CLI): abre uma conexão temporária em arquivo,
 * copia o banco de origem (`VACUUM INTO` — nenhuma escrita na origem), executa
 * a limpeza na cópia e descarta a cópia. O driver é injetado (`options.Database`)
 * para preservar a interceptação nos testes.
 */
function readOnlyDryRun(db, { now, log, Database } = {}) {
    const Driver = Database || require('better-sqlite3');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gdc-dryrun-'));
    const copyPath = path.join(tmpDir, 'snapshot.db');
    let copy = null;
    try {
        db.prepare('VACUUM INTO ?').run(copyPath);
        copy = new Driver(copyPath);
        return runDirectoryCleanup(copy, { now, log });
    } finally {
        if (copy) closeCleanupDatabase(copy);
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
}

/** Encerra a conexão (checkpoint WAL + close), tolerante a banco readonly. */
function closeCleanupDatabase(db) {
    return checkpointAndClose(db);
}

module.exports = {
    NINETY_DAYS_MS,
    runDirectoryCleanup,
    readOnlyDryRun,
    closeCleanupDatabase
};
