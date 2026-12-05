'use strict';

/**
 * Tokens efêmeros para autenticação do EventSource/SSE (fase P0-3).
 *
 * - Aleatórios (`crypto.randomBytes(32).toString('hex')`).
 * - Uso único: o token é removido no primeiro `consumeSseToken` válido.
 * - TTL curto (60s por padrão), com limpeza lazy a cada emissão/consumo para
 *   não acumular memória.
 */

const crypto = require('crypto');

const SSE_TOKEN_TTL_MS = 60 * 1000;

/** @type {Map<string, number>} token -> expiresAt (epoch ms) */
const tokens = new Map();

function cleanupExpiredSseTokens(now = Date.now()) {
    let removed = 0;
    for (const [token, expiresAt] of tokens) {
        if (expiresAt <= now) {
            tokens.delete(token);
            removed += 1;
        }
    }
    return removed;
}

/**
 * Gera e armazena um token de uso único.
 * @param {{ ttlMs?: number, now?: number }} [options]
 * @returns {{ token: string, expiresAt: number }}
 */
function issueSseToken(options = {}) {
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0
        ? Math.floor(options.ttlMs)
        : SSE_TOKEN_TTL_MS;

    cleanupExpiredSseTokens(now);

    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = now + ttlMs;
    tokens.set(token, expiresAt);
    return { token, expiresAt };
}

/**
 * Consome um token (uso único). Sempre remove o token encontrado, mesmo
 * expirado, para evitar reutilização.
 * @param {string} token
 * @param {{ now?: number }} [options]
 * @returns {boolean} true quando o token existia e ainda era válido.
 */
function consumeSseToken(token, options = {}) {
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    cleanupExpiredSseTokens(now);

    if (typeof token !== 'string' || !token) return false;
    if (!tokens.has(token)) return false;

    const expiresAt = tokens.get(token);
    tokens.delete(token);
    return expiresAt > now;
}

function getSseTokenCount() {
    return tokens.size;
}

/** Apenas para testes: limpa o estado em memória. */
function resetSseTokens() {
    tokens.clear();
}

module.exports = {
    SSE_TOKEN_TTL_MS,
    issueSseToken,
    consumeSseToken,
    cleanupExpiredSseTokens,
    getSseTokenCount,
    resetSseTokens
};
