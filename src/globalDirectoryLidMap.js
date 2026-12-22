'use strict';

/**
 * Mapeamento LID <-> telefone do diretório global (Fase 3 — escrita-segura).
 *
 * - `ensureIdentity(db, phone, { lid })`: garante a linha em `identities`
 *   (apenas fatos globais: `phone_e164`, `phone_last8`, `jid`, `lid`,
 *   `is_business`, `updated_at`) e grava o mapeamento em `lid_pn_map`.
 * - `recordLidMapping(db, lid, phone)`: upsert com `br_ddd_last8` (DDD +
 *   últimos 8) em números `+55`, eliminando colisões entre DDDs.
 * - `resolveLidFromPhone(db, phone)`: match exato e fuzzy por `br_ddd_last8`.
 * - `resolvePhoneFromLid(db, lid)`: LID -> `{ phone, jid }`.
 * - `findExistingIdentityRow(db, phone)`: match exato + fuzzy BR estável.
 *
 * Recebe a conexão SQLite por parâmetro (sem I/O, sem ciclos).
 */

const { extractBrDddLast8 } = require('./directoryPhone');

function last8(phone) {
    return phone && phone.length >= 8 ? phone.slice(-8) : phone || null;
}

/** Executa SQL tolerando conexão reaberta/DDL (nunca lança). */
function tryPrepare(db, sql, args, mode = 'run') {
    try {
        const stmt = db.prepare(sql);
        if (mode === 'get') return stmt.get(...args);
        if (mode === 'all') return stmt.all(...args);
        return stmt.run(...args);
    } catch (_) {
        return mode === 'all' ? [] : null;
    }
}

/**
 * Busca a linha de `identities` de um telefone: match exato primeiro; para BR,
 * fuzzy por `phone_last8` validado pela chave `br_ddd_last8` (não colide entre
 * DDDs de 2 dígitos, ex.: 61 vs 11).
 */
function findExistingIdentityRow(db, phone) {
    if (!phone || typeof phone !== 'string') return null;
    const exact = tryPrepare(db, `SELECT * FROM identities WHERE phone_e164 = ?`, [phone], 'get');
    if (exact) return exact;

    const brKey = extractBrDddLast8(phone);
    if (!brKey) return null;
    const rows = tryPrepare(
        db,
        `SELECT * FROM identities
         WHERE phone_last8 = ?
         ORDER BY length(phone_e164) DESC, updated_at DESC`,
        [brKey.slice(-8)],
        'all'
    ) || [];
    for (const candidate of rows) {
        if (extractBrDddLast8(candidate.phone_e164) === brKey) return candidate;
    }
    return null;
}

/**
 * Garante a linha em `identities` (fatos globais apenas) e grava o mapeamento
 * LID <-> telefone em `lid_pn_map` com `br_ddd_last8`.
 *
 * @returns {string|null} telefone efetivamente gravado (pode ser a variante
 *   de 12/13 dígitos já existente para a mesma chave BR).
 */
function ensureIdentity(db, phone, { lid = null, now = Date.now(), skipMap = false } = {}) {
    const existing = findExistingIdentityRow(db, phone);
    const normLid = lid || null;

    if (existing) {
        const nextLid = normLid || existing.lid || null;
        tryPrepare(
            db,
            `UPDATE identities SET phone_last8 = ?, jid = ?, lid = ?, updated_at = ? WHERE phone_e164 = ?`,
            [
                existing.phone_last8 || last8(existing.phone_e164),
                existing.jid || `${existing.phone_e164}@s.whatsapp.net`,
                nextLid,
                now,
                existing.phone_e164
            ]
        );
        if (normLid && !skipMap) recordLidMapping(db, normLid, existing.phone_e164, now);
        return existing.phone_e164;
    }

    tryPrepare(
        db,
        `INSERT OR IGNORE INTO identities (phone_e164, phone_last8, jid, lid, is_business, updated_at)
         VALUES (?, ?, ?, ?, 0, ?)`,
        [phone, last8(phone), `${phone}@s.whatsapp.net`, normLid, now]
    );
    if (normLid && !skipMap) recordLidMapping(db, normLid, phone, now);
    return phone;
}

/**
 * Upsert de `lid_pn_map` preservando `br_ddd_last8` (chave BR estável).
 * A `identity` é garantida antes (FK `ON DELETE CASCADE`).
 * @returns {boolean} true quando a gravação foi efetivada.
 */
function recordLidMapping(db, lid, phone, now = Date.now()) {
    if (!lid || typeof lid !== 'string' || !phone) return false;
    const normLid = `${lid.trim().split('@')[0].split(':')[0]}@lid`;
    if (normLid === '@lid') return false;

    const row = findExistingIdentityRow(db, phone);
    if (!row) {
        ensureIdentity(db, phone, { lid: null, now, skipMap: true });
    } else if (!row.lid) {
        tryPrepare(db, `UPDATE identities SET lid = ? WHERE phone_e164 = ?`, [normLid, row.phone_e164]);
    }
    phone = row ? row.phone_e164 : phone;

    const result = tryPrepare(
        db,
        `INSERT OR REPLACE INTO lid_pn_map (lid, phone_e164, jid, phone_last8, br_ddd_last8, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [normLid, phone, `${phone}@s.whatsapp.net`, last8(phone), extractBrDddLast8(phone), now]
    );
    return Boolean(result);
}

/**
 * Lookup de LID por telefone: match exato e, para BR, fuzzy por
 * `br_ddd_last8` (sem colidir DDD 61 com DDD 11).
 */
function resolveLidFromPhone(db, phone) {
    if (!phone || typeof phone !== 'string') return null;
    const exact = tryPrepare(
        db,
        `SELECT lid FROM lid_pn_map WHERE phone_e164 = ? ORDER BY updated_at DESC LIMIT 1`,
        [phone],
        'get'
    );
    if (exact?.lid) return exact.lid;

    const brKey = extractBrDddLast8(phone);
    if (!brKey) return null;
    const fuzzy = tryPrepare(
        db,
        `SELECT lid FROM lid_pn_map WHERE br_ddd_last8 = ? ORDER BY updated_at DESC LIMIT 1`,
        [brKey],
        'get'
    );
    return fuzzy?.lid || null;
}

/**
 * Resolve telefone/JID a partir de um LID (`lid_pn_map`).
 * @returns {{phone:string, jid:string}|null}
 */
function resolvePhoneFromLid(db, lid) {
    if (!lid || typeof lid !== 'string') return null;
    const normLid = `${lid.split('@')[0].split(':')[0]}@lid`;
    const row = tryPrepare(
        db,
        `SELECT phone_e164, jid FROM lid_pn_map WHERE lid = ?`,
        [normLid],
        'get'
    );
    return row ? { phone: row.phone_e164, jid: row.jid } : null;
}

module.exports = {
    tryPrepare,
    findExistingIdentityRow,
    ensureIdentity,
    recordLidMapping,
    resolveLidFromPhone,
    resolvePhoneFromLid
};
