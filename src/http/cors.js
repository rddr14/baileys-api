'use strict';

/**
 * CORS configurável por ambiente (fase P0-3).
 *
 * Regras:
 * - Requisições sem header `Origin` (server-to-server: PHP/Laravel, cURL,
 *   healthchecks) são sempre aceitas — CORS só afeta browsers.
 * - `CORS_ORIGINS` (CSV de origens exatas) restringe as origens permitidas.
 * - Sem `CORS_ORIGINS`:
 *   - `NODE_ENV=production`: bloqueia origens cross-origin desconhecidas e
 *     permite apenas same-origin (quando aplicável). Emite aviso no boot.
 *   - desenvolvimento/teste: mantém o comportamento permissivo local.
 *
 * O delegate do `cors` lê o ambiente a cada requisição para que a configuração
 * possa ser aplicada/testada dinamicamente.
 */

const cors = require('cors');

function getCorsOrigins(raw = process.env.CORS_ORIGINS) {
    return String(raw || '')
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean);
}

function isProduction(env = process.env) {
    return env.NODE_ENV === 'production';
}

function normalizeOrigin(value) {
    if (typeof value !== 'string' || !value.trim()) return null;
    try {
        return new URL(value.trim()).origin.toLowerCase();
    } catch (_) {
        return null;
    }
}

function getRequestOrigin(req) {
    const host = req && req.headers && req.headers.host;
    if (!host) return null;
    const forwardedProto = req.headers['x-forwarded-proto'];
    const proto = forwardedProto
        ? String(forwardedProto).split(',')[0].trim()
        : (req.protocol || 'http');
    return normalizeOrigin(`${proto}://${host}`);
}

function isSameOrigin(req, origin) {
    const expected = getRequestOrigin(req);
    const received = normalizeOrigin(origin);
    return Boolean(expected && received && expected === received);
}

/**
 * Resolve a política de CORS para a requisição. Exportado para testes.
 * @returns {{ allowed: boolean, reason: string }}
 */
function resolveCorsPolicy(req, env = process.env) {
    const origin = req && req.headers && req.headers.origin;
    if (!origin) return { allowed: true, reason: 'no-origin' };

    const configured = getCorsOrigins(env.CORS_ORIGINS);
    if (configured.length > 0) {
        const received = normalizeOrigin(origin);
        const allowed = configured.some((entry) => normalizeOrigin(entry) === received);
        return { allowed, reason: 'allowlist' };
    }

    if (isProduction(env)) {
        return { allowed: isSameOrigin(req, origin), reason: 'production-same-origin' };
    }

    return { allowed: true, reason: 'development' };
}

function createCorsMiddleware() {
    return cors((req, callback) => {
        const { allowed } = resolveCorsPolicy(req);
        // `origin: false` faz o pacote cors apenas chamar next() sem emitir
        // cabeçalhos CORS; o browser então bloqueia a leitura cross-origin.
        callback(null, allowed ? { origin: true } : { origin: false });
    });
}

/**
 * Aviso de boot quando produção roda sem allowlist explícita.
 * @returns {boolean} true quando o aviso foi emitido.
 */
function warnIfCorsUnconfigured({ env = process.env, warn = console.warn } = {}) {
    if (isProduction(env) && getCorsOrigins(env.CORS_ORIGINS).length === 0) {
        warn(
            '[security] CORS_ORIGINS não configurado em NODE_ENV=production. ' +
            'Somente requisições sem Origin (server-to-server) e same-origin serão aceitas. ' +
            'Configure CORS_ORIGINS com as origens exatas do painel, separadas por vírgula.'
        );
        return true;
    }
    return false;
}

module.exports = {
    createCorsMiddleware,
    getCorsOrigins,
    resolveCorsPolicy,
    warnIfCorsUnconfigured,
    normalizeOrigin,
    isSameOrigin
};
