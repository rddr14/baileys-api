'use strict';

/**
 * Normalização defensiva de valores de entrada (fase P2-1).
 *
 * Base sem dependências internas: só recebe dados já parseados do JSON/query
 * e devolve valores primitivos seguros. Nada aqui lança TypeError com `null`,
 * `undefined`, objetos, arrays ou números — funções que podem falhar de forma
 * esperada devolvem `null` e o chamador decide o HTTP 400.
 */

const JID_SUFFIXES = ['@s.whatsapp.net', '@g.us', '@lid', '@broadcast', '@newsletter'];

// Valores considerados "vazios" em contexto de campo obrigatório.
const EMPTY_LITERALS = new Set(['', 'null', 'undefined']);

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * String "utilizável": retorna `null` para `null`, `undefined`, booleanos,
 * objetos e números inválidos (`NaN`/`Infinity`) ou para literais
 * `"null"`/`"undefined"`. Números finitos viram string (`5511...`).
 */
function toSafeString(value) {
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (EMPTY_LITERALS.has(trimmed.toLowerCase())) return null;
        return trimmed;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
        return String(value);
    }
    return null;
}

/** Só dígitos (sem JID nem pontuação); `null` se nenhum dígito. */
function digitsOnly(value) {
    const str = toSafeString(value);
    if (!str) return null;
    const clean = str.replace(/@.*/, '').replace(/\D/g, '');
    return clean || null;
}

function hasJidSuffix(value) {
    return typeof value === 'string' && JID_SUFFIXES.some((suffix) => value.includes(suffix));
}

/**
 * Normaliza destinatário/contato. Retorna `null` quando a entrada é vazia ou
 * inválida. Com `{ allowJid: true }` (default) preserva JIDs já completos
 * (`@g.us`, `@lid`, etc.) para filtros/lookups que aceitam JID.
 */
function normalizeTarget(raw, { allowJid = true } = {}) {
    const str = toSafeString(raw);
    if (!str) return null;
    if (allowJid && hasJidSuffix(str)) return str;
    return digitsOnly(str);
}

/**
 * Normaliza uma lista de participantes/telefones vinda como string única,
 * array (misto) ou número. Devolve `null` se o campo estiver ausente e um
 * array (`[]` possível) quando presente. Itens inválidos são descartados.
 */
function normalizeTargetList(raw, { allowJid = false } = {}) {
    if (raw === null || raw === undefined) return null;
    const items = Array.isArray(raw) ? raw : [raw];
    const out = [];
    for (const item of items) {
        const norm = normalizeTarget(item, { allowJid });
        if (norm && !out.includes(norm)) out.push(norm);
    }
    return out;
}

/**
 * Mescla as opções de JID: retorna a string `<digitos>@s.whatsapp.net` ou,
 * quando o valor já tem sufixo reconhecido, mantém o JID original.
 */
function toPhoneJid(raw) {
    const str = toSafeString(raw);
    if (!str) return null;
    if (hasJidSuffix(str)) return str;
    const digits = digitsOnly(str);
    return digits ? `${digits}@s.whatsapp.net` : null;
}

/**
 * Converte em inteiro quando possível (`"12000"`, `12000`, `" 12000 "`).
 * Números em outros tipos/formatos retornam `null`.
 */
function toInteger(value) {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? Math.trunc(value) : null;
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!/^[+-]?\d+$/.test(trimmed)) return null;
        return Math.trunc(Number(trimmed));
    }
    return null;
}

module.exports = {
    JID_SUFFIXES,
    isPlainObject,
    toSafeString,
    digitsOnly,
    hasJidSuffix,
    normalizeTarget,
    normalizeTargetList,
    toPhoneJid,
    toInteger
};
