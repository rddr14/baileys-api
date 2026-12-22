'use strict';

/**
 * Canonicalização de telefones para o diretório global (fase 1 — phone-sanitizer).
 *
 * Módulo PURO: sem banco, sem I/O, sem dependências internas. Objetivo:
 * - `canonicalizePhoneE164(raw)`: aceita JIDs (`@s.whatsapp.net`, `@c.us`),
 *   espaços, pontuação e prefixo `+`, devolvendo apenas dígitos canônicos.
 * - `extractBrDddLast8(phoneE164)`: chave `br_ddd_last8` (DDD + últimos 8
 *   dígitos) para números brasileiros, eliminando colisões do antigo
 *   `phone_last8` entre DDDs diferentes.
 */

const MIN_PHONE_DIGITS = 8;
const BR_COUNTRY_CODE = '55';
const BR_DDD_LAST8_LENGTH = 10;

// JIDs que NÃO representam um telefone (grupo, lid, canal, broadcast).
const NON_PHONE_JID_SUFFIXES = ['@lid', '@g.us', '@broadcast', '@newsletter'];

/**
 * Extrai o usuário (`<digits>`) de um JID. Descarta dispositivo (`:12`) e
 * sufixos `@s.whatsapp.net` / `@c.us`.
 */
function phoneDigitsFromJid(raw) {
    const user = String(raw).trim().split('@')[0].split(':')[0];
    return user.replace(/\D/g, '');
}

/**
 * Canonicaliza um telefone (ou JID de telefone) em dígitos E.164-like.
 *
 * @param {string|null|undefined} raw
 * @returns {string|null} dígitos canônicos ou `null` quando inválido.
 */
function canonicalizePhoneE164(raw) {
    if (raw === null || raw === undefined) return null;
    if (typeof raw === 'number' && !Number.isSafeInteger(raw)) return null;

    const str = String(raw).trim();
    if (!str) return null;

    const lower = str.toLowerCase();
    if (NON_PHONE_JID_SUFFIXES.some((suffix) => lower.includes(suffix))) return null;

    const digits = lower.includes('@') ? phoneDigitsFromJid(str) : str.replace(/\D/g, '');
    if (!digits || digits.length < MIN_PHONE_DIGITS) return null;

    // Remove zeros de discagem internacional (`+55 00 61...`) mantendo o país.
    let canonical = digits;
    if (canonical.startsWith('0') && !canonical.startsWith('00')) {
        canonical = canonical.replace(/^0+/, '');
    }
    if (!canonical || canonical.length < MIN_PHONE_DIGITS) return null;
    return canonical;
}

/**
 * Retorna `DDD + últimos 8 dígitos` (10 dígitos) para números brasileiros.
 * Números que não começam com `55` retornam `null` (a chave é exclusiva do BR).
 *
 * Aceita 12 dígitos (`55 + DDD + 8`) e 13 dígitos (`55 + DDD + 9`, sem o `9`
 * móvel — chave estável entre o formato antigo de 8 e o atual de 9).
 *
 * @param {string|null|undefined} phoneE164 telefone canônico ou bruto.
 * @returns {string|null}
 */
function extractBrDddLast8(phoneE164) {
    const canonical = canonicalizePhoneE164(phoneE164);
    if (!canonical) return null;
    if (!canonical.startsWith(BR_COUNTRY_CODE)) return null;
    if (canonical.length < BR_COUNTRY_CODE.length + BR_DDD_LAST8_LENGTH) return null;

    const last8 = canonical.slice(-8);
    if (last8.length < 8) return null;
    const ddd = canonical.slice(BR_COUNTRY_CODE.length, BR_COUNTRY_CODE.length + 2);
    if (!/^\d{2}$/.test(ddd)) return null;

    const key = `${ddd}${last8}`;
    return key.length === BR_DDD_LAST8_LENGTH ? key : null;
}

/**
 * Coleta TODOS os telefones distintos de um texto de vCard (`waid=`/`waid:` e
 * `TEL...:`/`tel:`), NUNCA de `@lid`/`@g.us`. Sem `waid`, um JID
 * `@s.whatsapp.net`/`@c.us` no texto é aceito como telefone.
 *
 * @param {string|null|undefined} text
 * @returns {string[]} telefones canônicos únicos (ordem de aparição).
 */
function collectVcardPhones(text) {
    if (!text || typeof text !== 'string') return [];
    const lower = text.toLowerCase();
    if (lower.includes('@lid') || lower.includes('@g.us')) return [];

    const found = new Set();
    const add = (raw) => {
        const phone = canonicalizePhoneE164(raw);
        if (phone) found.add(phone);
    };

    for (const match of lower.matchAll(/waid\s*[=:]\s*([+\d][\d\s()-]*\d)/g)) {
        add(match[1]);
    }
    if (!found.size) {
        for (const match of lower.matchAll(/(?:^|[^a-z])(?:item\d+\.)?tel(?:[^:]*)?:\s*(?:tel:)?([+\d][\d\s()-]*\d)/g)) {
            add(match[1]);
        }
    }
    if (!found.size) {
        const jid = lower.match(/(\d{8,20})@(s\.whatsapp\.net|c\.us)/);
        if (jid) add(jid[1]);
    }
    return Array.from(found);
}

/**
 * Extrai o telefone embutido em um texto de vCard (`waid=`, `waid:`,
 * `TEL...:`, `tel:`) ou em um JID `@s.whatsapp.net`/`@c.us` — NUNCA de
 * `@lid`/`@g.us`. Retorna dígitos canônicos ou `null` quando ambíguo (múltiplos
 * telefones distintos sem mapeamento inequívoco).
 *
 * @param {string|null|undefined} text
 * @returns {string|null}
 */
function extractPhoneFromVcardText(text) {
    const phones = collectVcardPhones(text);
    return phones.length === 1 ? phones[0] : null;
}

/**
 * Indica se o telefone canônico é brasileiro (12 ou 13 dígitos com `55`).
 */
function isBrazilianPhone(phoneE164) {
    const canonical = canonicalizePhoneE164(phoneE164);
    if (!canonical || !canonical.startsWith(BR_COUNTRY_CODE)) return false;
    return canonical.length === 12 || canonical.length === 13;
}

module.exports = {
    MIN_PHONE_DIGITS,
    canonicalizePhoneE164,
    extractBrDddLast8,
    extractPhoneFromVcardText,
    collectVcardPhones,
    isBrazilianPhone
};
