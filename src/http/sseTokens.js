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

/**
 * Remove tokens cuja chave satisfaz `predicate` (usado por `sessionId` em
 * `deleteSession`/`resetSession`). Tokens de sessão são emitidos como
 * `<sessionId>.<random>` por `issueSseTokenForSession`.
 * @returns {number} quantidade removida.
 */
function clearSseTokensMatching(predicate) {
    if (typeof predicate !== 'function') return 0;
    let removed = 0;
    for (const token of Array.from(tokens.keys())) {
        let match = false;
        try { match = Boolean(predicate(token)); } catch (_) { match = false; }
        if (match) {
            tokens.delete(token);
            removed += 1;
        }
    }
    return removed;
}

/** Emite um token vinculado a um `sessionId` (prefijo `<sessionId>.`). */
function issueSseTokenForSession(sessionId, options = {}) {
    const issued = issueSseToken(options);
    const sessionToken = `${sessionId}.${issued.token}`;
    const expiresAt = tokens.get(issued.token);
    tokens.delete(issued.token);
    tokens.set(sessionToken, expiresAt);
    return { token: sessionToken, expiresAt };
}

/** Apenas para testes: limpa o estado em memória. */
function resetSseTokens() {
    tokens.clear();
}

module.exports = {
    SSE_TOKEN_TTL_MS,
    issueSseToken,
    issueSseTokenForSession,
    consumeSseToken,
    cleanupExpiredSseTokens,
    getSseTokenCount,
    clearSseTokensMatching,
    resetSseTokens
};
