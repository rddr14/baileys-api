'use strict';

/**
 * Cache limitado genérico + limpeza periódica (fase P1-3, prevenção de leaks).
 *
 * `createBoundedCache({ maxEntries, ttlMs, now })`:
 * - Impõe um teto de entradas com eviction por LRU (Map insere no fim e
 *   sobrescrever reaproveita a posição; `touch` move para o fim).
 * - TTL opcional: entradas expiradas saem na leitura (`get`) ou no sweep.
 * - `sweep()` remove expiradas (usado por um timer periódico com `.unref()`).
 *
 * `createSweepTimer({ intervalMs, run })` cria um `setInterval(...).unref()`
 * DEVOLVIDO ao chamador (que o para no shutdown). Sem disparo imediato.
 */

const DEFAULT_MAX_ENTRIES = 5000;

// `Date.now` dinâmico: lê o relógio a cada chamada (permite override em testes
// com fake timers e mantém a expiração correta em execuções longas).
function defaultNow() {
    return Date.now();
}

function createBoundedCache({ maxEntries = DEFAULT_MAX_ENTRIES, ttlMs = 0, now = defaultNow } = {}) {
    const max = Math.max(1, Math.floor(maxEntries) || DEFAULT_MAX_ENTRIES);
    const ttl = Number(ttlMs) > 0 ? Math.floor(ttlMs) : 0;
    /** @type {Map<string, { value: any, expiresAt: number }>} */
    const map = new Map();

    // TTL por entrada: vale mesmo quando o cache não tem `ttlMs` global (entradas
    // com `expiresAt` = 0 nunca expiram). `set` já grava `expiresAt` com o TTL
    // efetivo (global ou custom), então a checagem é sempre por entrada.
    function isExpired(entry, at) {
        return entry.expiresAt > 0 && entry.expiresAt <= at;
    }

    function touch(key, entry) {
        map.delete(key);
        map.set(key, entry);
    }

    function evictIfNeeded() {
        while (map.size > max) {
            const oldest = map.keys().next();
            if (oldest.done) break;
            map.delete(oldest.value);
        }
    }

    function get(key) {
        const entry = map.get(key);
        if (!entry) return undefined;
        if (isExpired(entry, now())) {
            map.delete(key);
            return undefined;
        }
        touch(key, entry);
        return entry.value;
    }

    function has(key) {
        const entry = map.get(key);
        if (!entry) return false;
        if (isExpired(entry, now())) {
            map.delete(key);
            return false;
        }
        return true;
    }

    function set(key, value, customTtlMs) {
        const at = now();
        const effectiveTtl = Number(customTtlMs) > 0 ? Math.floor(customTtlMs) : ttl;
        const entry = { value, expiresAt: effectiveTtl > 0 ? at + effectiveTtl : 0, at, ttlMs: effectiveTtl };
        if (map.has(key)) map.delete(key);
        map.set(key, entry);
        evictIfNeeded();
        return value;
    }

    function remove(key) {
        return map.delete(key);
    }

    function sweep() {
        // Sem TTL global ainda pode haver entradas com TTL customizado.
        if (ttl <= 0 && map.size === 0) return 0;
        const at = now();
        let removed = 0;
        for (const [key, entry] of map) {
            if (isExpired(entry, at)) {
                map.delete(key);
                removed += 1;
            }
        }
        return removed;
    }

    /** Metadados internos de uma entrada viva (`{ at, expiresAt, ttlMs }`) — diagnóstico/testes. */
    function getMeta(key) {
        const entry = map.get(key);
        if (!entry) return undefined;
        if (isExpired(entry, now())) {
            map.delete(key);
            return undefined;
        }
        return { value: entry.value, expiresAt: entry.expiresAt, ttlMs: entry.ttlMs || 0 };
    }

    return {
        get,
        has,
        getMeta,
        set,
        delete: remove,
        remove,
        sweep,
        clear: () => map.clear(),
        get size() { return map.size; },
        get maxEntries() { return max; },
        get ttlMs() { return ttl; },
        keys: () => map.keys()
    };
}

/**
 * Cria o intervalo de limpeza já com `.unref()`. O chamador guarda o handle e
 * chama `clearInterval(timer)` no shutdown.
 */
function createSweepTimer({ intervalMs, run, setIntervalFn = setInterval }) {
    const timer = setIntervalFn(() => {
        try { run(); } catch (_) {}
    }, intervalMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return timer;
}

module.exports = {
    DEFAULT_MAX_ENTRIES,
    createBoundedCache,
    createSweepTimer
};
