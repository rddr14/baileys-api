const Database = require('better-sqlite3');
const path = require('path');
const { isDbOpen, applyStandardPragmas, checkpointAndClose } = require('./utils/sqlite');
const { applySchema } = require('./globalDirectorySchema');
const { canonicalizePhoneE164 } = require('./directoryPhone');
const { sanitizeContactName, isSelfContamination } = require('./directorySanitizer');
const lidMap = require('./globalDirectoryLidMap');
const sessionRepo = require('./globalDirectorySessionRepo');
const { resolveDisplayName, toSessionDirView, toGlobalDirView } = require('./directoryDisplayName');
const { getDataDir } = require('./utils/dataDir');

const DB_PATH = path.join(getDataDir(), 'global_directory.db');

// P1-3: monta `?` pré-preparados para consultas `IN (...)` de tamanho fixo.
function buildInPlaceholders(count) {
    return Array.from({ length: count }, () => '?').join(', ');
}

// Cache das declarações `IN (...)` por tamanho de lote (máx. 500 por vez).
const IN_CHUNK_SIZE = 500;
const identityPlaceholderCache = {};

const db = new Database(DB_PATH);
// P1-1: WAL + synchronous NORMAL + busy_timeout (5000ms) centralizados.
applyStandardPragmas(db);

// Compatibilidade de boot: colunas adicionadas por migrações posteriores
// (source_session/source_type/expires_at, br_ddd_last8) — conexões reabertas.
for (const [table, column, type] of [
    ['lid_pn_map', 'br_ddd_last8', 'TEXT'],
    ['identities', 'source_session', 'TEXT'],
    ['identities', 'source_type', 'TEXT'],
    ['identities', 'expires_at', 'INTEGER']
]) {
    try {
        const exists = db
            .prepare(`PRAGMA table_info(${table})`)
            .all()
            .some((row) => row.name === column);
        if (!exists) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    } catch (_) {
        // Tabela ainda inexistente: o `applySchema` abaixo a cria completa.
    }
}
db.pragma('temp_store = MEMORY');
db.pragma('cache_size = -8000');

// P2-2/P3: esquema + migrações idempotentes (`phone_last8`, `br_ddd_last8`,
// `session_contacts`) extraídos para `globalDirectorySchema.js`.
applySchema(db);

// P3 (escrita-segura): escrita de `identities`/`session_contacts`/`lid_pn_map`
// extraída para `globalDirectorySessionRepo.js` (recebe a conexão `db`).
const stmts = {
    getIdentityByLid: db.prepare(`
        SELECT * FROM identities WHERE lid = ? LIMIT 1
    `),
    // P1-3: busca em LOTE (evita N+1). Declarações `IN` por tamanho em
    // `identityPlaceholderCache` (ver `getIdentitiesByPhones`).
    statsTotalIdentities: db.prepare(`SELECT COUNT(*) AS cnt FROM identities`),
    statsTotalLidMappings: db.prepare(`SELECT COUNT(*) AS cnt FROM lid_pn_map`),
    statsTotalCrmNamed: db.prepare(`SELECT COUNT(*) AS cnt FROM identities WHERE crm_name IS NOT NULL AND crm_name != ''`),
    statsTotalPushNamed: db.prepare(`SELECT COUNT(*) AS cnt FROM identities WHERE push_name IS NOT NULL AND push_name != ''`),
    statsTotalAddressbookNamed: db.prepare(`SELECT COUNT(*) AS cnt FROM identities WHERE addressbook_name IS NOT NULL AND addressbook_name != ''`),
    statsTotalSessionCrm: db.prepare(
        `SELECT COUNT(*) AS cnt FROM session_contacts
         WHERE crm_name IS NOT NULL AND crm_name != '' AND (expires_at IS NULL OR expires_at > ?)`
    ),
    statsTotalSessionAddressbook: db.prepare(
        `SELECT COUNT(*) AS cnt FROM session_contacts
         WHERE addressbook_name IS NOT NULL AND addressbook_name != '' AND (expires_at IS NULL OR expires_at > ?)`
    ),
    // Fase 5: métricas de `session_contacts` (ativos/expirados) e `lid_pn_map`.
    statsSessionContactsTotal: db.prepare(`SELECT COUNT(*) AS cnt FROM session_contacts`),
    statsSessionContactsActive: db.prepare(
        `SELECT COUNT(*) AS cnt FROM session_contacts WHERE (expires_at IS NULL OR expires_at > ?)`
    ),
    statsSessionContactsExpired: db.prepare(
        `SELECT COUNT(*) AS cnt FROM session_contacts WHERE (expires_at IS NOT NULL AND expires_at <= ?)`
    ),
    searchIdentitiesByText: db.prepare(`
        SELECT phone_e164 FROM identities
        WHERE lower(coalesce(crm_name, '')) LIKE ?
           OR lower(coalesce(addressbook_name, '')) LIKE ?
           OR lower(coalesce(push_name, '')) LIKE ?
           OR lower(coalesce(verified_name, '')) LIKE ?
           OR lower(coalesce(vcard_name, '')) LIKE ?
           OR phone_e164 LIKE ?
        ORDER BY updated_at DESC
        LIMIT ?
    `)
};

/** Normaliza telefone/JID em dígitos E.164 (P3: `directoryPhone`). */
function normalizePhone(raw) {
    return canonicalizePhoneE164(raw);
}

/** Normaliza um LID para `<id>@lid`. */
function normalizeLid(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed.includes('@lid')) return null;
    const user = trimmed.split('@')[0].split(':')[0];
    if (!user) return null;
    return `${user}@lid`;
}

/** Últimos 8 dígitos de um telefone. */
function last8(phone) {
    if (!phone || typeof phone !== 'string') return null;
    return phone.length >= 8 ? phone.slice(-8) : phone;
}

/** Guardrails únicos de nome (`directorySanitizer`). */
function isInvalidName(name) {
    return sanitizeContactName(name) === null;
}

/** Fase 4: detecção de auto-contaminação (nome do dono em número terceiro). */
function checkSelfContamination(params) {
    return isSelfContamination(params);
}

/** Mapeia LID <-> telefone em `lid_pn_map` (P3: com `br_ddd_last8`). */
function recordLidMapping(lid, pnOrJid) {
    const normLid = normalizeLid(lid);
    const normPhone = normalizePhone(pnOrJid);
    if (!normLid || !normPhone) return false;
    return lidMap.recordLidMapping(db, normLid, normPhone);
}

/** Resolve telefone/JID a partir de um LID. */
function resolvePhoneFromLid(lid) {
    const normLid = normalizeLid(lid);
    if (!normLid) return null;
    return sessionRepo.resolvePhoneFromLid(db, normLid);
}

/** Resolve LID por telefone (P3: prioriza `br_ddd_last8` em `+55`). */
function resolveLidFromPhone(phone) {
    const normPhone = normalizePhone(phone);
    if (!normPhone) return null;
    return sessionRepo.resolveLidFromPhone(db, normPhone);
}

/**
 * Inserts or merges a contact record (P3 — escrita-segura). `identities`
 * recebe apenas fatos globais (`lid`, `push_name`, `verified_name`,
 * `is_business`); nomes privados vão para `session_contacts` com precedência
 * `manual > crm > agenda > vcard` — uma sessão NUNCA sobrescreve outra.
 *
 * @param {object} params
 * @param {string} params.sourceSession sessão que grava (ex.: 'sessao_a')
 * @param {'agenda'|'vcard'|'crm'|'manual'} [params.sourceType]
 * @param {number} [params.ttlDays] dias de expiração (null = sem expiração)
 * @param {string} [params.syncBatchId] UUID do lote de agenda em andamento
 * @returns {string|null} telefone canônico gravado.
 */
function upsertIdentity(params = {}) {
    return sessionRepo.persistContactWrite(db, params);
}

/** Lote CRM (`source_type = 'crm'`, sem expiração) em uma transação. */
function bulkSyncCrm(records, options = {}) {
    if (!Array.isArray(records) || records.length === 0) return 0;
    return sessionRepo.syncCrmRecords(db, records, options);
}

/** Grava contato privado de sessão (`manual > crm > agenda > vcard`). */
function upsertSessionContact(sessionId, phone, data = {}) {
    return sessionRepo.upsertSessionContact(db, sessionId, phone, data);
}

/** Reconcilia agenda da sessão por UUID, preservando `manual`/`crm`/`vcard`. */
function reconcileSessionAgenda(sessionId, syncBatchId) {
    return sessionRepo.reconcileSessionAgenda(db, sessionId, syncBatchId);
}

function safeParseJson(raw) {
    if (!raw || typeof raw !== 'string') return null;
    try {
        return JSON.parse(raw);
    } catch (_) {
        return null;
    }
}

/**
 * Resolve identidade por telefone, JID ou LID.
 *
 * Fase 5 (leitura-deterministica): com `options.sessionId`, a identidade é
 * mesclada com `session_contacts` da sessão (TTL filtrado no SQL) usando a
 * ordem única de `resolveDisplayName` (`src/directoryDisplayName.js`).
 */
function resolveIdentity(phoneOrJidOrLid, options = {}) {
    if (!phoneOrJidOrLid) return null;

    const normLid = normalizeLid(String(phoneOrJidOrLid));
    let normPhone = normalizePhone(phoneOrJidOrLid);
    let row = null;

    if (normLid) {
        const mapped = resolvePhoneFromLid(normLid);
        if (mapped?.phone) {
            normPhone = mapped.phone;
        }
        row = stmts.getIdentityByLid.get(normLid) || null;
    }

    if (!row && normPhone) {
        row = lidMap.findExistingIdentityRow(db, normPhone);
    }

    if (!row) return null;
    const resolved = buildResolvedIdentity(row, normLid);
    if (!resolved) return null;
    return applySessionView(resolved, options?.sessionId || null);
}

/**
 * Consulta do endpoint `/directory/resolve/:query`: tenta a chave como enviada
 * e, para números crus, o JID `${E.164}@s.whatsapp.net` (linhas legadas sem
 * canonicalização). Mesma prioridade única de `resolveIdentity`.
 */
function searchIdentityForSession(query, options = {}) {
    if (!query) return null;
    const direct = resolveIdentity(query, options);
    if (direct) return direct;
    const normPhone = normalizePhone(query);
    if (!normPhone) return null;
    return resolveIdentity(`${normPhone}@s.whatsapp.net`, options);
}

/** Aplica o nome privado da sessão (se houver) sobre a identidade global. */
function applySessionView(resolved, sessionId, providedRow = null) {
    if (!sessionId) return resolved;
    const sessionRow = providedRow || sessionRepo.getSessionContact(db, sessionId, resolved.phone);
    if (!sessionRow || (!sessionRow.addressbook_name && !sessionRow.crm_name)) return resolved;
    const name = resolveDisplayName({
        sessionContact: null,
        sessionDir: toSessionDirView(sessionRow),
        globalDir: toGlobalDirView(resolved)
    });
    return {
        ...resolved,
        name,
        sessionName: name,
        addressbookName: sessionRow.addressbook_name || null,
        crmName: sessionRow.crm_name || null,
        crmContext: safeParseJson(sessionRow.crm_context),
        sessionSourceType: sessionRow.source_type || null
    };
}

/** Monta o objeto público de identidade a partir de uma linha de `identities`. */
function buildResolvedIdentity(row, normLid = null) {
    if (!row) return null;
    const resolvedLid = row.lid || normLid || resolveLidFromPhone(row.phone_e164) || null;
    const bestName =
        row.addressbook_name ||
        row.crm_name ||
        row.verified_name ||
        row.push_name ||
        row.vcard_name ||
        null;
    const bestPushName =
        row.push_name ||
        row.verified_name ||
        row.vcard_name ||
        row.addressbook_name ||
        row.crm_name ||
        null;

    return {
        phone: row.phone_e164,
        jid: row.jid,
        lid: resolvedLid,
        name: bestName,
        pushName: bestPushName,
        crmName: row.crm_name || null,
        crmContext: safeParseJson(row.crm_context),
        addressbookName: row.addressbook_name || null,
        verifiedName: row.verified_name || null,
        vcardName: row.vcard_name || null,
        isBusiness: Boolean(row.is_business)
    };
}

function getIdentitiesByIdentityPhonesStmt(size) {
    if (!identityPlaceholderCache[size]) {
        identityPlaceholderCache[size] = db.prepare(
            `SELECT * FROM identities WHERE phone_e164 IN (${buildInPlaceholders(size)})`
        );
    }
    return identityPlaceholderCache[size];
}

/**
 * P1-3: resolve VÁRIOS telefones normalizados em LOTE (evita N+1). Retorna um
 * `Map<phone_e164, identidade>` apenas para os telefones encontrados por match
 * exato. Valores não normalizáveis/duplicados são ignorados. Sem fallback fuzzy
 * — o chamador decide o que fazer quando não houver match exato.
 *
 * Fase 5: `options.sessionId` mescla os nomes privados da sessão (uma única
 * consulta `IN (...)`, com TTL filtrado no SQL) e NÃO herda CRM/sessão de
 * outra sessão.
 *
 * @param {Iterable<string>} phones
 * @param {{ sessionId?: string|null }} [options]
 */
function getIdentitiesByPhones(phones, options = {}) {
    const result = new Map();
    if (!phones) return result;
    const unique = [];
    const seen = new Set();
    for (const raw of phones) {
        const norm = normalizePhone(raw);
        if (!norm || seen.has(norm)) continue;
        seen.add(norm);
        unique.push(norm);
    }
    const sessionId = options?.sessionId || null;
    for (let i = 0; i < unique.length; i += IN_CHUNK_SIZE) {
        const chunk = unique.slice(i, i + IN_CHUNK_SIZE);
        try {
            const rows = getIdentitiesByIdentityPhonesStmt(chunk.length).all(...chunk);
            for (const row of rows) {
                result.set(row.phone_e164, buildResolvedIdentity(row, null));
            }
        } catch (_) {
            // Falha de SQLite não deve quebrar listagens: segue sem os matches do lote.
        }
    }
    if (!sessionId || result.size === 0) return result;

    const sessionRows = getSessionContactsByPhones(sessionId, Array.from(result.keys()));
    for (const [phone, sessionRow] of sessionRows) {
        const global = result.get(phone);
        if (!global) continue;
        result.set(phone, applySessionView(global, sessionId, sessionRow));
    }
    return result;
}

/** Linhas ativas (TTL no SQL) de `session_contacts` para os telefones do lote. */
function getSessionContactsByPhones(sessionId, phones, now = Date.now()) {
    const found = new Map();
    if (!sessionId || !Array.isArray(phones) || phones.length === 0) return found;
    for (let i = 0; i < phones.length; i += IN_CHUNK_SIZE) {
        const chunk = phones.slice(i, i + IN_CHUNK_SIZE);
        try {
            const rows = db.prepare(
                `SELECT * FROM session_contacts
                 WHERE session_id = ? AND phone_e164 IN (${buildInPlaceholders(chunk.length)})
                   AND (expires_at IS NULL OR expires_at > ?)`
            ).all(sessionId, ...chunk, now);
            for (const row of rows) found.set(row.phone_e164, row);
        } catch (_) {
            // Tolerante a conexão reaberta/DDL: sem nomes privados neste bloco.
        }
    }
    return found;
}

/**
 * Searches identities in the global directory by phone fragment or display name.
 */
function searchIdentities(term, limit = 50) {
    if (!term || typeof term !== 'string') return [];
    const trimmed = term.trim().toLowerCase();
    if (!trimmed) return [];
    const like = `%${trimmed}%`;
    const rows = stmts.searchIdentitiesByText.all(like, like, like, like, like, like, limit);
    const results = [];
    for (const r of rows) {
        const resolved = resolveIdentity(r.phone_e164);
        if (resolved) results.push(resolved);
    }
    return results;
}

/** Contagens agregadas do diretório (campos legados preservados). */
function getStats() {
    const now = Date.now();
    // P3: nomes privados vivem em `session_contacts`; os campos legados somam
    // os registros privados ativos (tolerante a conexão reaberta/DDL).
    const count = (stmt, args = []) => {
        try {
            return stmt.get(...args).cnt;
        } catch (_) {
            return 0;
        }
    };
    return {
        totalIdentities: count(stmts.statsTotalIdentities),
        totalLidMappings: count(stmts.statsTotalLidMappings),
        totalCrmNamed: count(stmts.statsTotalSessionCrm, [now]) + count(stmts.statsTotalCrmNamed),
        totalPushNamed: count(stmts.statsTotalPushNamed),
        totalAddressbookNamed: count(stmts.statsTotalSessionAddressbook, [now]) + count(stmts.statsTotalAddressbookNamed),
        // Fase 5: contagens determinísticas de nomes privados e mapeamentos LID.
        identities: {
            total: count(stmts.statsTotalIdentities)
        },
        sessionContacts: {
            total: count(stmts.statsSessionContactsTotal),
            active: count(stmts.statsSessionContactsActive, [now]),
            expired: count(stmts.statsSessionContactsExpired, [now])
        },
        lidPnMap: {
            total: count(stmts.statsTotalLidMappings)
        }
    };
}

/** Encerramento limpo (P1-1): checkpoint + close, idempotente. */
function closeGlobalDirectory() {
    if (!isDbOpen(db)) return false;
    return checkpointAndClose(db);
}

module.exports = {
    db,
    normalizePhone,
    normalizeLid,
    last8,
    isInvalidName,
    isSelfContamination: checkSelfContamination,
    getSessionContact: (sessionId, phone, now) => sessionRepo.getSessionContact(db, sessionId, phone, now),
    recordLidMapping,
    resolvePhoneFromLid,
    resolveLidFromPhone,
    upsertIdentity,
    upsertSessionContact,
    reconcileSessionAgenda,
    bulkSyncCrm,
    resolveIdentity,
    searchIdentityForSession,
    getIdentitiesByPhones,
    getSessionContactsByPhones,
    searchIdentities,
    getStats,
    closeGlobalDirectory
};
