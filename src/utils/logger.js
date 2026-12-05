'use strict';

/**
 * Logger estruturado leve (fase P1-3).
 *
 * Sem dependências externas (apenas builtins). Configuração por ambiente, lida
 * a cada log para poder ser ajustada/testada dinamicamente:
 * - `LOG_LEVEL`: debug | info | warn | error | silent (default `info`).
 * - `LOG_FORMAT`: `json` (uma linha JSON estruturada) ou `text` (legível).
 *   Default seguro para PM2: `json` em `NODE_ENV=production`, `text` fora.
 *
 * Segurança: campos sensíveis (`secret`, `apikey`, `apiKey`, `authorization`,
 * `token`, `password` e variações) são redigidos automaticamente, tanto no
 * objeto de metadados quanto em strings soltas (ex.: `Authorization: Bearer ...`).
 */

const LEVELS = Object.freeze({ debug: 10, info: 20, warn: 30, error: 40, silent: 99 });
const DEFAULT_LEVEL = 'info';
const REDACTED = '[REDACTED]';

// Chaves cujo conteúdo nunca deve aparecer nos logs (comparação normalizada).
const SENSITIVE_KEYS = new Set([
    'secret', 'apikey', 'api_key', 'authorization', 'token', 'password',
    'passwd', 'accesstoken', 'access_token', 'refreshtoken', 'refresh_token',
    'sse_token', 'ssetoken', 'cookie', 'set-cookie'
]);

// Padrões para redigir strings soltas (mensagens de erro, URLs com credenciais...).
const SENSITIVE_PATTERNS = [
    [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, `$1${REDACTED}`],
    [/\b(x-api-key|apikey|api_key|authorization|x-webhook-secret)\b\s*[:=]\s*"[^"]*"/gi, `$1: "${REDACTED}"`],
    [/\b(x-api-key|apikey|api_key|authorization|x-webhook-secret)\b\s*[:=]\s*(?!Bearer)[^\s,;]+/gi, `$1=${REDACTED}`],
    [/\b(secret|token|password)\b\s*[:=]\s*"[^"]*"/gi, `$1: "${REDACTED}"`],
    [/\b(secret|token|password)\b\s*[:=]\s*(?!Bearer)[^\s,;]+/gi, `$1=${REDACTED}`]
];

const SENSITIVE_SUBSTRINGS = ['secret', 'password', 'passwd', 'apikey', 'authorization', 'token', 'cookie'];

function normalizeKey(key) {
    // Case-insensitive; remove separadores comuns (`api_key` == `apiKey`).
    return String(key).replace(/[\s_-]/g, '').toLowerCase();
}

function isSensitiveKey(key) {
    const normalized = normalizeKey(key);
    if (SENSITIVE_KEYS.has(normalized)) return true;
    // Cobre variações como `sessionToken`, `webhookSecret`, `xApiKey`.
    return SENSITIVE_SUBSTRINGS.some((needle) => normalized.includes(needle));
}

/** Redige o valor de uma string (não altera objetos/arrays aninhados). */
function redactString(value) {
    let out = value;
    for (const [pattern, replacement] of SENSITIVE_PATTERNS) {
        out = out.replace(pattern, replacement);
    }
    return out;
}

/** Cópia profunda com campos sensíveis redigidos (sem mutar a entrada). */
function redact(value, depth = 0) {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return redactString(value);
    if (typeof value !== 'object') return value;
    if (depth > 6) return '[Truncated]';
    if (value instanceof Error) {
        return { name: value.name, message: redactString(value.message || '') };
    }
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));

    const out = {};
    for (const [key, item] of Object.entries(value)) {
        out[key] = isSensitiveKey(key) ? REDACTED : redact(item, depth + 1);
    }
    return out;
}

/** Normaliza o nível configurado (fallback `info`, `silent` explícito). */
function getLogLevel(env = process.env) {
    const raw = String(env.LOG_LEVEL || '').trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(LEVELS, raw) ? raw : DEFAULT_LEVEL;
}

/** Formato efetivo: `json`/`text` explícitos ou default por ambiente. */
function getLogFormat(env = process.env) {
    const raw = String(env.LOG_FORMAT || '').trim().toLowerCase();
    if (raw === 'json' || raw === 'text') return raw;
    return env.NODE_ENV === 'production' ? 'json' : 'text';
}

function isLevelEnabled(level, env = process.env) {
    const current = getLogLevel(env);
    if (current === 'silent') return false;
    return LEVELS[level] >= LEVELS[current];
}

/** Serializa erros/objetos de metadados (já redigidos e serializáveis). */
function toSerializable(value) {
    if (value === null || value === undefined) return value;
    if (value instanceof Error) return { name: value.name, message: redactString(value.message || '') };
    return redact(value);
}

function buildEntry(level, msg, meta, now) {
    const entry = {
        ts: new Date(now).toISOString(),
        level,
        msg: redactString(String(msg === undefined ? '' : msg))
    };
    if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
        Object.assign(entry, toSerializable(meta));
    } else if (meta !== undefined) {
        entry.detail = toSerializable(meta);
    }
    return entry;
}

function formatText(entry) {
    const { ts, level, msg, detail, ...rest } = entry;
    const extras = Object.keys(rest).length ? ` ${JSON.stringify(rest)}` : '';
    const base = `${ts} ${level.toUpperCase()} ${msg}${extras}`;
    return detail !== undefined ? `${base} ${JSON.stringify(detail)}` : base;
}

function writeLine(entry, format, sink) {
    const line = format === 'json' ? JSON.stringify(entry) : formatText(entry);
    if (entry.level === 'error') sink.error(line);
    else if (entry.level === 'warn') sink.warn(line);
    else sink.log(line);
}

/**
 * Cria um logger com `debug/info/warn/error` + `child(bindings)`.
 * Opções injetáveis (teste): `env`, `sink` ({ log, warn, error }), `now`.
 */
function createLogger(options = {}) {
    const sink = options.sink || console;
    const now = typeof options.now === 'function' ? options.now : Date.now;
    const baseMeta = options.meta && typeof options.meta === 'object' ? options.meta : null;

    function emit(level, msg, meta) {
        const env = options.env || process.env;
        if (!isLevelEnabled(level, env)) return false;
        const merged = baseMeta
            ? { ...baseMeta, ...(meta && typeof meta === 'object' ? meta : {}) }
            : meta;
        const entry = buildEntry(level, msg, merged, now());
        writeLine(entry, getLogFormat(env), sink);
        return true;
    }

    return {
        debug: (msg, meta) => emit('debug', msg, meta),
        info: (msg, meta) => emit('info', msg, meta),
        warn: (msg, meta) => emit('warn', msg, meta),
        error: (msg, meta) => emit('error', msg, meta),
        enabled: (level) => isLevelEnabled(level, options.env || process.env),
        child(bindings) {
            return createLogger({ ...options, meta: { ...(baseMeta || {}), ...(bindings || {}) } });
        }
    };
}

// Instância compartilhada do processo (lê env a cada log).
const logger = createLogger();

module.exports = {
    LEVELS,
    REDACTED,
    createLogger,
    logger,
    redact,
    redactString,
    isSensitiveKey,
    getLogLevel,
    getLogFormat,
    isLevelEnabled
};
