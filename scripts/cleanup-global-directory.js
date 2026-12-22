#!/usr/bin/env node
'use strict';

/**
 * Limpeza periodica do diretorio global (global_directory.db) — Fase 6
 * (limpeza-segura).
 *
 * NUNCA destroi evidencias de LID. Regras exatas de `runDirectoryCleanup`
 * (`src/globalDirectoryCleanup.js`):
 *  1. Deleta APENAS `session_contacts` vencidos (`expires_at <= now`);
 *     `manual`/`crm` (`expires_at = NULL`) permanecem intactos.
 *  2. Limpa `push_name` antigo (> 90 dias) em `identities` (NULL), SEM deletar
 *     a linha e SEM perder `lid`/`verified_name`.
 *  3. Remove linhas de `identities` apenas quando nao possuem `lid`, nem
 *     `verified_name`, nem `session_contacts` e estao inativas ha > 90 dias.
 *  4. Remove mapeamentos `lid_pn_map` orfaos (sem identidade correspondente).
 *
 * Uso:
 *   node scripts/cleanup-global-directory.js [--dry-run] [--db <caminho>]
 *
 * `--db` permite apontar para um banco alternativo (testes usam SQLite
 * temporário); sem ele, usa o `global_directory.db` do projeto.
 *
 * `--dry-run` reporta as contagens EXATAS de cada etapa sem alterar o banco
 * (aberto em modo somente-leitura + transacao revertida).
 *
 * Pode ser executado via cron, ex.:
 *   0 3 * * * /usr/bin/node /opt/baileys-api/scripts/cleanup-global-directory.js
 */

const path = require('path');
const Database = require('better-sqlite3');
const { runDirectoryCleanup, readOnlyDryRun, closeCleanupDatabase } = require('../src/globalDirectoryCleanup');

function readDbPathArg(argv) {
    const index = argv.indexOf('--db');
    if (index === -1) return null;
    const value = argv[index + 1];
    return value && !value.startsWith('--') ? path.resolve(value) : null;
}

const DB_PATH = readDbPathArg(process.argv) || path.join(__dirname, '..', 'global_directory.db');

const DRY_RUN = process.argv.includes('--dry-run');
const now = Date.now();

// `--dry-run`: conexão SOMENTE-LEITURA + limpeza em transação revertida —
// contagens exatas e zero escritas. Banco ausente não é criado.
const db = new Database(DB_PATH, DRY_RUN ? { readonly: true, fileMustExist: true } : undefined);

function log(msg) {
    console.log(`[${new Date().toISOString()}] ${msg}`);
}

try {
    const report = DRY_RUN
        ? readOnlyDryRun(db, { now, log })
        : runDirectoryCleanup(db, { now, log });
    const {
        expiredSessionContacts, stalePushNames, staleIdentities, orphanLidMappings, remaining
    } = report;
    const suffix = DRY_RUN ? ' (seria removido)' : ' (removidos)';

    log(`session_contacts vencidos${suffix}: ${expiredSessionContacts.count}`);
    log(`push_name antigos limpos${DRY_RUN ? ' (seriam)' : ''}: ${stalePushNames.count}`);
    log(`identities inativas${suffix}: ${staleIdentities.count}`);
    log(`lid_pn_map orfaos${suffix}: ${orphanLidMappings.count}`);
    log(`Restantes — identities: ${remaining.identities} | lid_pn_map: ${remaining.lidPnMap} | session_contacts: ${remaining.sessionContacts}`);
    log(DRY_RUN ? 'Modo dry-run: nenhuma alteracao foi feita.' : 'Limpeza concluida.');
} finally {
    closeCleanupDatabase(db);
}
