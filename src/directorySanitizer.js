'use strict';

/**
 * Guardrails de higiene de nomes para o diretório global (fase 1 — phone-sanitizer).
 *
 * Módulo PURO: sem banco, sem I/O, sem dependências internas.
 * - `sanitizeContactName(rawName)`: rejeita lixo, placeholders e telefones
 *   usados como nome; devolve o nome aparado ou `null`.
 * - `isSelfContamination({...})`: detecta a gravação do nome da própria sessão
 *   em um número de terceiro.
 */

const { canonicalizePhoneE164 } = require('./directoryPhone');

// Placeholders conhecidos (comparação em minúsculas, após `trim`).
const PLACEHOLDER_NAMES = new Set([
    'desconhecido',
    'desconhecida',
    'unknown',
    'whatsapp',
    'você',
    'voce',
    'eu',
    'sem nome',
    'cliente whatsapp',
    'null',
    'undefined'
]);

// Símbolos/pontuação/emoji isolados que não formam nome útil.
const MIN_ALPHANUMERIC_CHARS = 2;
// Nome que é, na prática, um telefone (ex.: `+55 61 99999-9999`).
const PHONE_LIKE_NAME = /^\+?\d[\d\s()-]{6,}$/;

function normalizeName(name) {
    if (typeof name !== 'string') return null;
    const trimmed = name.trim();
    if (!trimmed) return null;
    return trimmed;
}

/**
 * Higieniza um nome de contato.
 *
 * Rejeita:
 * - não-strings, strings vazias e apenas espaços;
 * - strings com menos de 2 caracteres alfanuméricos (ex.: `.`, `-`, `~`, `😀`);
 * - nomes que são números de telefone (`^\+?\d[\d\s()-]{6,}$`);
 * - placeholders (`Desconhecido`, `Unknown`, `WhatsApp`, `Você`, `Eu`, ...).
 *
 * @param {unknown} rawName
 * @returns {string|null} nome aparado ou `null` quando inválido.
 */
function sanitizeContactName(rawName) {
    const name = normalizeName(rawName);
    if (!name) return null;

    if (PLACEHOLDER_NAMES.has(name.toLowerCase())) return null;

    if (PHONE_LIKE_NAME.test(name)) return null;

    const alphanumeric = name.match(/[\p{L}\p{N}]/gu);
    if (!alphanumeric || alphanumeric.length < MIN_ALPHANUMERIC_CHARS) return null;

    return name;
}

/**
 * Comparação normalizada de nomes (case/diacríticos/espaços).
 */
function normalizeNameForCompare(name) {
    const sanitized = normalizeName(name);
    if (!sanitized) return null;
    return sanitized
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Detecta auto-contaminação da sessão: o nome do DONO da sessão sendo gravado
 * em um número de TERCEIRO (alvo diferente do número da própria sessão).
 *
 * @param {object} params
 * @param {string} params.targetPhone telefone alvo da gravação.
 * @param {string} params.candidateName nome candidato a gravar.
 * @param {string} params.sessionOwnPhone telefone da própria sessão.
 * @param {string} params.sessionOwnName nome/perfil da própria sessão.
 * @returns {boolean} `true` quando a gravação deve ser bloqueada.
 */
function isSelfContamination({ targetPhone, candidateName, sessionOwnPhone, sessionOwnName } = {}) {
    const target = canonicalizePhoneE164(targetPhone);
    const own = canonicalizePhoneE164(sessionOwnPhone);
    const candidate = normalizeNameForCompare(candidateName);
    const ownName = normalizeNameForCompare(sessionOwnName);

    if (!target || !candidate || !ownName) return false;
    if (!own) return false;
    if (target === own) return false;

    return candidate === ownName;
}

module.exports = {
    PLACEHOLDER_NAMES,
    PHONE_LIKE_NAME,
    sanitizeContactName,
    normalizeNameForCompare,
    isSelfContamination
};
