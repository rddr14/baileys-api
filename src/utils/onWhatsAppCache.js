'use strict';

/**
 * Cache em memória para `sock.onWhatsApp` (fase P2-2).
 *
 * Consultas de existência de número (check-number, perfil, resolução de JID,
 * busca de contatos e disparos em massa) repetem o MESMO número em rajadas.
 * Sem cache, cada requisição gera uma chamada desnecessária ao WhatsApp.
 *
 * Características:
 * - TTL curto por entrada (default 15min / `ONWHATSAPP_CACHE_TTL_MS`).
 * - Teto de entradas com eviction LRU (default 5000 / `ONWHATSAPP_CACHE_MAX_ENTRIES`).
 * - Coalescing de chamadas concorrentes: um único `onWhatsApp` em voo por número.
 * - Erros NÃO são cacheados (fallback do chamador permanece idêntico).
 *
 * O cache é POR SOCKET (cada `sock` tem sua própria `Map`), então não há mistura
 * de sessões. `clearOnWhatsAppCache`/`removeCachedOnWhatsApp` limpam no reset/
 * delete de sessão. Vive em `src/utils/` (depende só de `utils/memoryCache`) para
 * que `src/http/*` e `src/evolution/*` a consumam sem criar dependência de domínio.
 */

const { createBoundedCache } = require('./memoryCache');

const ONWHATSAPP_CACHE_TTL_MS = 15 * 60 * 1000;
const ONWHATSAPP_CACHE_MAX_ENTRIES = 5000;

// WeakMap<sock, cacheBounded>: descartado junto com o socket (sem vazamento).
const cachesBySock = new WeakMap();
// WeakMap<sock, Map<number, Promise>>: coalescing de consultas em voo.
const inflightBySock = new WeakMap();

function readPositiveEnv(name, fallback) {
    const raw = Number(process.env[name]);
    if (!Number.isFinite(raw) || raw <= 0) return fallback;
    return Math.floor(raw);
}

/** TTL efetivo (lê o env a cada chamada para permitir override em testes). */
function getOnWhatsAppCacheTtlMs() {
    return readPositiveEnv('ONWHATSAPP_CACHE_TTL_MS', ONWHATSAPP_CACHE_TTL_MS);
}

function getOnWhatsAppCacheMaxEntries() {
    return readPositiveEnv('ONWHATSAPP_CACHE_MAX_ENTRIES', ONWHATSAPP_CACHE_MAX_ENTRIES);
}

function normalizeNumber(number) {
    if (number === null || number === undefined) return '';
    return String(number).replace(/@.*/g, '').replace(/[^0-9]/g, '');
}

function getCache(sock, onCreate) {
    let cache = cachesBySock.get(sock);
    if (!cache) {
        cache = onCreate();
        cachesBySock.set(sock, cache);
    }
    return cache;
}

function defaultCache() {
    return createBoundedCache({
        maxEntries: getOnWhatsAppCacheMaxEntries(),
        ttlMs: getOnWhatsAppCacheTtlMs()
    });
}

/**
 * Consulta `onWhatsApp` com cache TTL. Retorna o MESMO formato do Baileys
 * (array de `{ jid, exists }`) para preservar os consumidores.
 *
 * @param {object} sock socket Baileys (precisa de `onWhatsApp`).
 * @param {string} number número ou JID de entrada.
 * @param {{ cache?: object, maxEntries?: number, ttlMs?: number }} [options]
 *   `cache` permite injetar um cache controlado (testes).
 * @returns {Promise<Array<{ jid?: string, exists: boolean }>>}
 */
async function cachedOnWhatsApp(sock, number, options = {}) {
    const key = normalizeNumber(number);
    if (!key || !sock || typeof sock.onWhatsApp !== 'function') {
        return (await sock.onWhatsApp(number)) || [];
    }

    const cache = options.cache
        || getCache(sock, () => (options.ttlMs !== undefined || options.maxEntries !== undefined
            ? createBoundedCache({
                maxEntries: options.maxEntries || getOnWhatsAppCacheMaxEntries(),
                ttlMs: options.ttlMs !== undefined ? options.ttlMs : getOnWhatsAppCacheTtlMs()
            })
            : defaultCache()));

    const cached = cache.get(key);
    if (cached !== undefined) return cached;

    let inflight = inflightBySock.get(sock);
    if (!inflight) {
        inflight = new Map();
        inflightBySock.set(sock, inflight);
    }
    const pending = inflight.get(key);
    if (pending) return pending;

    const promise = (async () => {
        try {
            const result = await sock.onWhatsApp(number);
            const value = Array.isArray(result) ? result : [];
            cache.set(key, value);
            return value;
        } finally {
            inflight.delete(key);
        }
    })();

    inflight.set(key, promise);
    return promise;
}

/** Remove um número do cache do socket (ex.: após ativar/desativar conta). */
function removeCachedOnWhatsApp(sock, number) {
    const cache = sock && cachesBySock.get(sock);
    if (!cache) return false;
    return cache.delete(normalizeNumber(number));
}

/** Limpa TODO o cache de um socket (reset/delete de sessão). */
function clearOnWhatsAppCache(sock) {
    if (!sock) return false;
    const cache = cachesBySock.get(sock);
    if (cache && typeof cache.clear === 'function') cache.clear();
    const inflight = inflightBySock.get(sock);
    if (inflight) inflight.clear();
    return true;
}

module.exports = {
    ONWHATSAPP_CACHE_TTL_MS,
    ONWHATSAPP_CACHE_MAX_ENTRIES,
    getOnWhatsAppCacheTtlMs,
    getOnWhatsAppCacheMaxEntries,
    cachedOnWhatsApp,
    removeCachedOnWhatsApp,
    clearOnWhatsAppCache
};
