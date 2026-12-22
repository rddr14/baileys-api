'use strict';

/**
 * Camada de escrita segura do diretório global (Fase 3 — escrita-segura).
 *
 * Responsabilidades:
 * - `session_contacts`: nomes PRIVADOS por sessão (agenda/crm/manual/vcard)
 *   com hierarquia de precedência `manual > crm > agenda > vcard`; uma sessão
 *   nunca sobrescreve registros de outra.
 * - `identities`: apenas fatos globais da conta (`lid`, `push_name`,
 *   `verified_name`, `is_business`, `updated_at`) — nunca nomes privados.
 * - `reconcileSessionAgenda()`: reconciliação de exclusões de agenda por UUID
 *   (`syncBatchId`), preservando `manual`/`crm`/`vcard`.
 *
 * O mapeamento LID <-> telefone (`lid_pn_map` + `br_ddd_last8`) fica em
 * `globalDirectoryLidMap.js`. Recebe a conexão SQLite por parâmetro (sem I/O e
 * sem ciclos: não importa `globalDirectory.js`). Esquema garantido por
 * `globalDirectorySchema`.
 */

const { canonicalizePhoneE164 } = require('./directoryPhone');
const { sanitizeContactName } = require('./directorySanitizer');
const lidMap = require('./globalDirectoryLidMap');

// Tolerância a conexão reaberta/DDL: escrita de fatos globais nunca lança.
const { tryPrepare } = lidMap;

const SESSION_SOURCE_TYPES = ['agenda', 'vcard', 'crm', 'manual'];

// Hierarquia de precedência: maior número vence. `vcard` NUNCA supera
// `agenda`, `crm` ou `manual`.
const SOURCE_PRIORITY = { vcard: 1, agenda: 2, crm: 3, manual: 4 };

// `vcard` observado enquanto a sessão está conectada (captura Baileys, fase 4).
const TRANSIENT_VCARD_SOURCE = 'vcard_live';

// TTL padrão de nomes observados via contatos do WhatsApp (agenda).
const DEFAULT_AGENDA_TTL_DAYS = 30;
const DEFAULT_VCARD_TTL_DAYS = 7;

function normalizeSessionId(sessionId) {
    return sessionId === null || sessionId === undefined ? null : String(sessionId).trim() || null;
}

function normalizeSourceType(sourceType) {
    const value = typeof sourceType === 'string' ? sourceType.trim().toLowerCase() : '';
    return SESSION_SOURCE_TYPES.includes(value) ? value : null;
}

function last8(phone) {
    return phone && phone.length >= 8 ? phone.slice(-8) : phone || null;
}
function sourcePriority(sourceType) {
    return SOURCE_PRIORITY[sourceType] || 0;
}
function isValidBatchId(syncBatchId) {
    return typeof syncBatchId === 'string' && syncBatchId.trim().length > 0;
}
/**
 * Fase 4: vCard capturado ao vivo pelos eventos Baileys. A mensagem já trouxe
 * `FN`/`displayName` pareados com o telefone extraído de `waid`/`TEL`; a gravação
 * é permitida somente quando não há registro da sessão (fonte mais baixa) e o
 * lote é um UUID gerado pela captura. Reenvios idênticos são atualizados; nomes
 * divergentes são descartados por ambiguidade.
 */
function isTransientVcard(data, now) {
    if (!data || data.vcardSource !== TRANSIENT_VCARD_SOURCE) return false;
    const ttlDays = data.ttlDays === undefined || data.ttlDays === null ? null : Number(data.ttlDays);
    if (ttlDays !== null && ttlDays !== 0) return false;
    return isValidBatchId(data.syncBatchId) && Number.isFinite(now);
}
function serializeCrmContext(crmContext) {
    if (crmContext === undefined || crmContext === null) return null;
    return typeof crmContext === 'string' ? crmContext : JSON.stringify(crmContext);
}
function expiresFromTtl(ttlDays, now = Date.now()) {
    return ttlDays ? now + (Number(ttlDays) * 86400 * 1000) : null;
}

// Identidades (fatos globais) — mapeamento LID em `globalDirectoryLidMap.js`.

/** `identities` (fatos globais) + mapeamento LID com `br_ddd_last8`. */
function ensureIdentity(db, phone, { lid = null, now = Date.now() } = {}) {
    return lidMap.ensureIdentity(db, phone, { lid, now });
}

/** Upsert de `lid_pn_map` preservando `br_ddd_last8`. */
function recordLidMapping(db, lid, phone, now = Date.now()) {
    return lidMap.recordLidMapping(db, lid, phone, now);
}

/**
 * Atualiza apenas fatos globais da conta em `identities` (`lid`, `push_name`,
 * `verified_name`, `is_business`, `updated_at`), nunca nomes privados.
 *
 * @returns {string|null} telefone canônico gravado.
 */
function upsertGlobalIdentity(db, { phone, lid, pushName, verifiedName, isBusiness } = {}, now = Date.now()) {
    let normPhone = canonicalizePhoneE164(phone);
    const normLid = lid && String(lid).includes('@lid') ? lid : null;
    if (!normPhone && normLid) {
        const mapped = lidMap.resolvePhoneFromLid(db, normLid);
        if (mapped?.phone) normPhone = mapped.phone;
    }
    if (!normPhone) return null;

    const validPushName = sanitizeContactName(pushName);
    const validVerifiedName = sanitizeContactName(verifiedName);
    const existing = lidMap.findExistingIdentityRow(db, normPhone);

    if (!existing) {
        tryPrepare(
            db,
            `INSERT OR IGNORE INTO identities (
                phone_e164, phone_last8, jid, lid, verified_name, push_name, is_business, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [normPhone, last8(normPhone), `${normPhone}@s.whatsapp.net`, normLid,
                validVerifiedName, validPushName, isBusiness ? 1 : 0, now]
        );
        if (normLid) recordLidMapping(db, normLid, normPhone, now);
        return normPhone;
    }

    tryPrepare(
        db,
        `UPDATE identities SET phone_last8 = ?, jid = ?, lid = ?, verified_name = ?,
                push_name = ?, is_business = ?, updated_at = ? WHERE phone_e164 = ?`,
        [
            existing.phone_last8 || last8(existing.phone_e164),
            existing.jid || `${existing.phone_e164}@s.whatsapp.net`,
            normLid || existing.lid || null,
            validVerifiedName || existing.verified_name || null,
            validPushName || existing.push_name || null,
            existing.is_business || (isBusiness ? 1 : 0),
            now,
            existing.phone_e164
        ]
    );
    if (normLid) recordLidMapping(db, normLid, existing.phone_e164, now);
    return existing.phone_e164;
}

// ---------------------------------------------------------------------
// session_contacts (nomes privados).
// ---------------------------------------------------------------------

const PREFERRED_NAME_COLUMN = {
    manual: 'addressbook_name',
    agenda: 'addressbook_name',
    vcard: 'addressbook_name',
    crm: 'crm_name'
};

/**
 * Grava um nome privado de UMA sessão respeitando a hierarquia
 * `manual > crm > agenda > vcard` (um `vcard` nunca sobrescreve `agenda`,
 * `crm` ou `manual`). Uma sessão nunca altera registros de outra.
 *
 * @returns {{phone:string, sessionId:string, written:boolean, reason:string, sourceType:string}|null}
 */
function upsertSessionContact(db, sessionId, phone, data = {}, now = Date.now()) {
    const sid = normalizeSessionId(sessionId);
    if (!sid) return null;
    let normPhone = canonicalizePhoneE164(phone);
    if (!normPhone && data.lid) {
        const mapped = lidMap.resolvePhoneFromLid(db, data.lid);
        if (mapped?.phone) normPhone = mapped.phone;
    }
    if (!normPhone) return null;

    const requested = normalizeSourceType(data.sourceType) || 'agenda';
    const lid = data.lid && String(data.lid).includes('@lid') ? data.lid : null;
    ensureIdentity(db, normPhone, { lid, now });

    const syncBatchId = isValidBatchId(data.syncBatchId) ? data.syncBatchId.trim() : null;
    const transientVcard = isTransientVcard(data, now);
    const preferredColumn = PREFERRED_NAME_COLUMN[requested];
    // Captura ao vivo de vCard: o nome válido SEMPRE é o pareado com o telefone
    // dentro do próprio bloco BEGIN:VCARD...END:VCARD (nunca `displayName` solto).
    const candidateName = transientVcard && requested === 'vcard'
        ? data.vcardFn
        : data[preferredColumn === 'crm_name' ? 'crmName' : 'addressbookName'];
    const name = sanitizeContactName(candidateName);

    // Candidato sem nome válido: só pode carimbar o lote de agenda.
    if (!name && !(requested === 'agenda' && syncBatchId)) {
        return { phone: normPhone, sessionId: sid, written: false, reason: 'invalid_name', sourceType: requested };
    }

    const existing = db
        .prepare(`SELECT * FROM session_contacts WHERE session_id = ? AND phone_e164 = ?`)
        .get(sid, normPhone) || null;
    let canReplace = !existing || sourcePriority(requested) > sourcePriority(existing.source_type);
    if (existing && transientVcard) {
        // vCard ao vivo só ocupa registro vazio ou repete um vCard anterior.
        const sameVcard = existing.source_type === 'vcard' && existing.addressbook_name === name;
        canReplace = sourcePriority(existing.source_type) === 0 || sameVcard;
    }

    if (existing && !canReplace) {
        if (requested === 'agenda' && syncBatchId && existing.source_type === 'agenda') {
            db.prepare(
                `UPDATE session_contacts SET sync_batch_id = ?, updated_at = ? WHERE session_id = ? AND phone_e164 = ?`
            ).run(syncBatchId, now, sid, normPhone);
        }
        return { phone: normPhone, sessionId: sid, written: false, reason: 'lower_precedence', sourceType: existing.source_type };
    }

    let ttlDays = data.ttlDays;
    if (ttlDays === undefined) {
        if (requested === 'crm' || requested === 'manual') ttlDays = null;
        else if (requested === 'vcard') ttlDays = DEFAULT_VCARD_TTL_DAYS;
        else ttlDays = DEFAULT_AGENDA_TTL_DAYS;
    }
    const expiresAt = expiresFromTtl(ttlDays, now);
    const crmContext = serializeCrmContext(data.crmContext);
    const addressbookName = requested === 'crm' ? null : name;
    const crmName = requested === 'crm' ? name : null;

    if (!existing) {
        db.prepare(
            `INSERT INTO session_contacts (
                session_id, phone_e164, addressbook_name, crm_name, crm_context,
                source_type, sync_batch_id, updated_at, expires_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(sid, normPhone, addressbookName, crmName, crmContext, requested, syncBatchId, now, expiresAt);
        return { phone: normPhone, sessionId: sid, written: true, reason: 'inserted', sourceType: requested };
    }

    // Repetição idêntica de um vCard ao vivo: apenas carimba a observação.
    if (transientVcard && existing.source_type === 'vcard') {
        db.prepare(
            `UPDATE session_contacts SET sync_batch_id = ?, updated_at = ?, expires_at = NULL
             WHERE session_id = ? AND phone_e164 = ?`
        ).run(syncBatchId, now, sid, normPhone);
        return { phone: normPhone, sessionId: sid, written: true, reason: 'refreshed', sourceType: requested };
    }

    // Fonte superior: troca a fonte e mantém o outro nome (histórico privado).
    db.prepare(
        `UPDATE session_contacts SET
            addressbook_name = ?, crm_name = ?, crm_context = ?,
            source_type = ?, sync_batch_id = ?, updated_at = ?, expires_at = ?
         WHERE session_id = ? AND phone_e164 = ?`
    ).run(
        addressbookName || existing.addressbook_name || null,
        crmName || existing.crm_name || null,
        crmContext !== null ? crmContext : (existing.crm_context || null),
        requested,
        syncBatchId,
        now,
        transientVcard
            ? (expiresAt ?? (requested === 'vcard' ? null : existing.expires_at ?? null))
            : (requested === 'agenda' || requested === 'vcard' ? (expiresAt ?? existing.expires_at ?? null) : null),
        sid,
        normPhone
    );
    return { phone: normPhone, sessionId: sid, written: true, reason: 'updated', sourceType: requested };
}

function reconcileSessionAgenda(db, sessionId, syncBatchId) {
    const sid = normalizeSessionId(sessionId);
    const batch = isValidBatchId(syncBatchId) ? syncBatchId.trim() : '';
    if (!sid || !batch) return { reconciled: 0, skipped: 'invalid_batch' };

    const batchCount = db
        .prepare(
            `SELECT COUNT(*) AS cnt FROM session_contacts
             WHERE session_id = ? AND source_type = 'agenda' AND sync_batch_id = ?`
        )
        .get(sid, batch).cnt;
    if (!batchCount) return { reconciled: 0, skipped: 'empty_batch' };

    const result = db
        .prepare(
            `DELETE FROM session_contacts
             WHERE session_id = ? AND source_type = 'agenda'
               AND (sync_batch_id IS NULL OR sync_batch_id != ?)`
        )
        .run(sid, batch);
    return { reconciled: result.changes };
}

/** Nome privado da sessão para um telefone, ignorando registros vencidos (TTL). */
function getSessionContact(db, sessionId, phone, now = Date.now()) {
    const sid = normalizeSessionId(sessionId);
    const normPhone = canonicalizePhoneE164(phone);
    if (!sid || !normPhone) return null;
    return db.prepare(
        `SELECT * FROM session_contacts WHERE session_id = ? AND phone_e164 = ?
           AND (expires_at IS NULL OR expires_at > ?)`
    ).get(sid, normPhone, now) || null;
}

/**
 * Escrita principal (compatível com a assinatura de `upsertIdentity`): fatos
 * globais vão para `identities`; nomes privados vão para `session_contacts`
 * (sessão + fonte) ou, sem sessão, como espelho legado em `identities` (CRM).
 *
 * @returns {string|null} telefone canônico ou `null` quando inválido.
 */
function persistContactWrite(db, params = {}, now = Date.now()) {
    const normLid = params.lid && String(params.lid).includes('@lid') ? params.lid : null;
    let normPhone = canonicalizePhoneE164(params.phone);
    if (!normPhone && normLid) {
        const mapped = lidMap.resolvePhoneFromLid(db, normLid);
        if (mapped?.phone) normPhone = mapped.phone;
    }
    if (!normPhone) return null;

    const phone = upsertGlobalIdentity(
        db,
        { phone: normPhone, lid: normLid, pushName: params.pushName, verifiedName: params.verifiedName, isBusiness: params.isBusiness },
        now
    ) || normPhone;

    const sessionId = normalizeSessionId(params.sourceSession);
    const source = normalizeSourceType(params.sourceType);
    if (!sessionId && source === 'crm') {
        // Lote global (sem sessão): espelho legado lido pela busca/diretório.
        db.prepare(
            `UPDATE identities SET crm_name = ?, crm_context = ?, source_type = 'crm', updated_at = ?
             WHERE phone_e164 = ?`
        ).run(
            sanitizeContactName(params.crmName),
            serializeCrmContext(params.crmContext),
            now,
            phone
        );
        return phone;
    }
    if (sessionId && source) {
        const sessionData = {
            addressbookName: params.addressbookName,
            crmName: params.crmName,
            crmContext: params.crmContext,
            sourceType: source,
            ttlDays: params.ttlDays,
            syncBatchId: params.syncBatchId
        };
        const transientVcard = isTransientVcard(params, now);
        if (transientVcard) {
            // Nome SEMPRE pareado ao telefone da própria linha do vCard.
            sessionData.vcardFn = params.vcardFn;
            sessionData.vcardSource = TRANSIENT_VCARD_SOURCE;
        }
        upsertSessionContact(db, sessionId, phone, sessionData, now);
    }
    return phone;
}

/**
 * Grava lote CRM (`source_type = 'crm'`, `expires_at = NULL`) em transação.
 * Com `sessionId` escopa na sessão; sem sessão espelha no global.
 * @returns {number} registros gravados.
 */
function syncCrmRecords(db, records, { sessionId = null } = {}) {
    if (!Array.isArray(records) || records.length === 0) return 0;
    const sid = normalizeSessionId(sessionId);
    const run = db.transaction((list) => {
        let synced = 0;
        for (const rec of list) {
            if (!rec) continue;
            const normalized = { ...rec, sourceType: 'crm', ttlDays: null };
            if (sid) normalized.sourceSession = sid;
            if (persistContactWrite(db, normalized)) synced++;
        }
        return synced;
    });
    return run(records);
}

module.exports = {
    SESSION_SOURCE_TYPES,
    SOURCE_PRIORITY,
    TRANSIENT_VCARD_SOURCE,
    DEFAULT_AGENDA_TTL_DAYS,
    DEFAULT_VCARD_TTL_DAYS,
    ensureIdentity,
    recordLidMapping,
    resolveLidFromPhone: lidMap.resolveLidFromPhone,
    resolvePhoneFromLid: lidMap.resolvePhoneFromLid,
    upsertGlobalIdentity,
    upsertSessionContact,
    reconcileSessionAgenda,
    getSessionContact,
    persistContactWrite,
    syncCrmRecords,
    sourcePriority,
    normalizeSourceType
};
