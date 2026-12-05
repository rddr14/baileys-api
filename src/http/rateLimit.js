'use strict';

/**
 * Rate limiting perimetral (fase P2-2).
 *
 * Aplica `express-rate-limit` apenas nos endpoints SENSÍVEIS, mantendo as
 * demais rotas intactas. Retorna uma resposta JSON CONSISTENTE quando o limite
 * é excedido (HTTP 429 + `Retry-After`), sem vazar detalhes internos.
 *
 * Limites configuráveis (janela em ms, por IP):
 * - `RATE_LIMIT_AUTH_*`    — emissão de token SSE / operações de auth.
 * - `RATE_LIMIT_SESSION_*` — criar/resetar/deletar sessão e logout.
 * - `RATE_LIMIT_BULK_*`    — envios/disparos em massa.
 * - `RATE_LIMIT_SYNC_*`    — sincronização do diretório global.
 *
 * Respeita proxies reais via `TRUST_PROXY` (ver `resolveTrustProxy`) — nunca
 * confia em `X-Forwarded-For` sem configuração explícita.
 *
 * Para testes determinísticos, um `store`/`limit` pode ser injetado nas
 * factories (`createRateLimiter`), mas o default usa o store em memória.
 */

const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const { logger } = require('../utils/logger');

const DEFAULT_WINDOW_MS = 60 * 1000;

// Presets. `max` default é conservador; sobrescrevível por env.
const PRESETS = {
    auth: { max: 30, prefix: 'RATE_LIMIT_AUTH' },
    session: { max: 30, prefix: 'RATE_LIMIT_SESSION' },
    bulk: { max: 120, prefix: 'RATE_LIMIT_BULK' },
    sync: { max: 30, prefix: 'RATE_LIMIT_SYNC' }
};

function readPositiveInt(value, fallback) {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) return fallback;
    return Math.floor(num);
}

function readWindow(prefix) {
    return readPositiveInt(process.env[`${prefix}_WINDOW_MS`], DEFAULT_WINDOW_MS);
}

/**
 * Resolve a política de `trust proxy` a partir de `TRUST_PROXY`.
 * - não definido/vazio → `false` (não confia em headers de proxy);
 * - `true` → confia no primeiro hop (use com cautela);
 * - número → número de hops;
 * - qualquer outro texto → usado como lista de sub-redes/LOOPBACK (Express).
 */
function resolveTrustProxy(env = process.env) {
    const raw = env.TRUST_PROXY;
    if (raw === undefined || raw === null || String(raw).trim() === '') return false;
    const value = String(raw).trim();
    const lower = value.toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;
    if (/^\d+$/.test(value)) return Number(value);
    return value;
}

function rateLimitExceededHandler(req, res) {
    try {
        logger.warn('rate_limit.exceeded', {
            ip: req.ip,
            method: req.method,
            path: req.path
        });
    } catch (_) {}
    const retryAfterSec = Math.max(1, Number(res.getHeader('Retry-After')) || 1);
    return res.status(429).json({
        success: false,
        error: 'Muitas requisições. Tente novamente mais tarde.',
        code: 'RATE_LIMITED',
        retryAfter: retryAfterSec
    });
}

function buildOptions(presetName) {
    const preset = PRESETS[presetName] || PRESETS.session;
    const max = readPositiveInt(process.env[`${preset.prefix}_MAX`], preset.max);
    const windowMs = readWindow(preset.prefix);
    return { preset, max, windowMs };
}

/**
 * Cria (ou reaproveita) um middleware de rate limiting para um preset.
 * `options.overrides` permite injetar `store`/`limit`/`windowMs` em testes.
 */
function createRateLimiter(presetName = 'session', overrides = {}) {
    const { preset, max, windowMs } = buildOptions(presetName);
    return rateLimit({
        windowMs: overrides.windowMs || windowMs,
        limit: overrides.limit || max,
        standardHeaders: 'draft-7',
        legacyHeaders: false,
        keyGenerator: (req, res) => ipKeyGenerator(req.ip || req.socket?.remoteAddress || '', 56),
        handler: overrides.handler || rateLimitExceededHandler,
        skipSuccessfulRequests: Boolean(overrides.skipSuccessfulRequests),
        skip: overrides.skip || (() => false),
        store: overrides.store,
        passOnStoreError: true
    });
}

// Instâncias reutilizadas (uma por preset) para não recriar o store a cada request.
const limiters = {
    auth: createRateLimiter('auth'),
    session: createRateLimiter('session'),
    bulk: createRateLimiter('bulk'),
    sync: createRateLimiter('sync')
};

module.exports = {
    PRESETS,
    DEFAULT_WINDOW_MS,
    resolveTrustProxy,
    createRateLimiter,
    rateLimitExceededHandler,
    limiters,
    authLimiter: limiters.auth,
    sessionLimiter: limiters.session,
    bulkLimiter: limiters.bulk,
    syncLimiter: limiters.sync
};
