'use strict';

/**
 * Camada de validação de entrada (fase P2-1).
 *
 * Helpers puros e sem dependências internas além de `validationValues.js`.
 * As rotas nativas (`src/routes/*`) e Evolution (`src/evolution/*`) usam
 * `invalid()`/`validationErrorPayload()` para responder HTTP 400 com payload
 * JSON consistente, sem stack trace, sem PII e sem echo de valores inválidos.
 *
 * Payload padrão:
 *   { status: 'ERROR', error: '<mensagem>', code: '<código>', details: [ { field, message } ] }
 *
 * `res.json` só serializa `status`/`error`/`code`/`details`, então clientes que
 * validam apenas `error` (ou apenas o status code) continuam compatíveis; o
 * campo `status` mantém o contrato da camada Evolution (compatibilidade Evolution API v2).
 */

const values = require('./validationValues');

// Campos cujo nome nunca deve aparecer num detalhe (evita reflexão de PII).
const SENSITIVE_FIELD_REGEX = /(text|message|body|caption|content|code|audio|file|base64|image|video|document|media|title|name)/i;
const SAFE_FIELD_REGEX = /^[A-Za-z][A-Za-z0-9_.\[\]]{0,63}$/;

function sanitizeField(field) {
    if (typeof field !== 'string') return 'input';
    if (!SAFE_FIELD_REGEX.test(field)) return 'input';
    if (SENSITIVE_FIELD_REGEX.test(field)) return 'input';
    return field;
}

/** Detalhe estruturado e seguro (sem valores, sem nomes de conteúdo). */
function detail(field, message) {
    return { field: sanitizeField(field), message: String(message) };
}

/** Normaliza uma lista de strings/objetos de detalhe. */
function toDetails(list) {
    if (!Array.isArray(list)) return [];
    return list
        .map((entry) => {
            if (typeof entry === 'string') return detail('input', entry);
            if (entry && typeof entry === 'object') return detail(entry.field, entry.message || 'inválido');
            return null;
        })
        .filter(Boolean);
}

function validationErrorPayload(message, details = [], code = 'VALIDATION_ERROR') {
    return {
        status: 'ERROR',
        error: String(message || 'Entrada inválida.'),
        code: String(code || 'VALIDATION_ERROR'),
        details: toDetails(details)
    };
}

/**
 * Responde HTTP 400 com o payload de validação. Retorna `undefined` apenas
 * para facilitar `return sendInvalid(res, ...)` dentro dos handlers.
 */
function sendInvalid(res, message, details, code = 'VALIDATION_ERROR') {
    return res.status(400).json(validationErrorPayload(message, details, code));
}

/**
 * Coletor encadeável: acumula falhas e só responde quando `respond()` é
 * chamado. A primeira mensagem vira `error`; os detalhes ficam em `details`.
 */
class ValidationCollector {
    constructor(baseMessage) {
        this.baseMessage = baseMessage || 'Entrada inválida.';
        this.details = [];
    }

    get hasErrors() {
        return this.details.length > 0;
    }

    /**
     * `null`/`undefined`/vazio → erro; senão retorna a string segura.
     * `allowJid: true` (P3-1B) preserva JIDs completos (`@lid`, `@g.us`, ...)
     * em operações sobre mensagens/chats já existentes.
     */
    requireTarget(field, raw, message, { allowJid = false } = {}) {
        const norm = values.normalizeTarget(raw, { allowJid });
        if (!norm) this.details.push(detail(field, message || 'obrigatório e com formato válido (somente números ou JID).'));
        return norm;
    }

    requireString(field, raw, message) {
        const norm = values.toSafeString(raw);
        if (!norm) this.details.push(detail(field, message || 'obrigatório (texto não vazio).'));
        return norm;
    }

    optionalString(field, raw, message) {
        if (raw === null || raw === undefined || raw === '') return null;
        const norm = values.toSafeString(raw);
        if (!norm) this.details.push(detail(field, message || 'deve ser texto.'));
        return norm;
    }

    requireStringList(field, raw, { message } = {}) {
        const list = values.normalizeTargetList(raw);
        if (!list) {
            this.details.push(detail(field, message || 'obrigatório (array de valores).'));
            return [];
        }
        return Array.isArray(raw) ? raw : list;
    }

    /** Lista de destinatários/participantes (aceita string única, array misto). */
    requireTargetList(field, raw, { allowJid = false, message } = {}) {
        const list = values.normalizeTargetList(raw, { allowJid });
        if (!list || list.length === 0) {
            this.details.push(detail(field, message || 'obrigatório e com pelo menos um destinatário/participante válido.'));
            return [];
        }
        return list;
    }

    /** Campo numérico obrigatório dentro de [min, max]; retorna `null` no erro. */
    requireNumberInRange(field, raw, { min, max, integer = true, message } = {}) {
        if (raw === null || raw === undefined || raw === '') {
            this.details.push(detail(field, message || 'obrigatório.'));
            return null;
        }
        const num = toNumber(raw, integer);
        if (num === null || Number.isNaN(num)) {
            this.details.push(detail(field, 'deve ser numérico.'));
            return null;
        }
        if ((min !== undefined && num < min) || (max !== undefined && num > max)) {
            this.details.push(detail(field, message || rangeMessage(min, max, integer)));
            return null;
        }
        return num;
    }

    /**
     * Idêntico a `requireNumberInRange`, mas não grava erro para valores de tipos
     * não numéricos (objeto/booleano). Usado onde o comportamento histórico é
     * "ignorar e seguir" (ex.: `delay` da Evolution). Números fora do teto e
     * strings inválidas continuam gerando erro.
     */
    normalizeOptionalNumber(field, raw, { min, max, integer = true, message } = {}) {
        if (typeof raw !== 'string' && typeof raw !== 'number') return null;
        return this.requireNumberInRange(field, raw, { min, max, integer, message });
    }

    respond(res, code = 'VALIDATION_ERROR') {
        if (!this.hasErrors) return undefined;
        return sendInvalid(res, this.details[0].message, this.details, code);
    }
}

function rangeMessage(min, max, integer) {
    const unit = integer ? 'inteiro' : '';
    if (min !== undefined && max !== undefined) {
        return `deve ser um número ${unit} entre ${min} e ${max}.`.replace(/\s+/g, ' ');
    }
    if (min !== undefined) return `deve ser um número ${unit} maior ou igual a ${min}.`.replace(/\s+/g, ' ');
    if (max !== undefined) return `deve ser um número ${unit} menor ou igual a ${max}.`.replace(/\s+/g, ' ');
    return `deve ser um número ${unit}.`.replace(/\s+/g, ' ');
}

function toNumber(raw, integer) {
    if (integer) return values.toInteger(raw);
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
    if (typeof raw === 'string' && raw.trim() !== '') {
        const parsed = Number(raw.trim());
        return Number.isFinite(parsed) ? parsed : NaN;
    }
    return null;
}

module.exports = {
    ...values,
    detail,
    validationErrorPayload,
    sendInvalid,
    ValidationCollector
};
