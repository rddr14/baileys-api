'use strict';

/**
 * Índice de pushName por sessão com cache curto (fase P3-2B) + paginação
 * opcional compartilhada pelas listagens.
 *
 * - `buildContactIndexForStore(store, { maxEntries })`: índice
 *   `jid -> { jid, pushName, name }` de UMA store (primeiro nome válido vence),
 *   com cap de entradas.
 * - `buildSessionContactIndex(sessionId, store, options)`: reusa o índice acima
 *   por sessão via cache limitado com TTL curto (`utils/memoryCache`). O cache
 *   guarda referência à `store`; se a store mudar, o índice é reconstruído.
 * - `invalidatePushNameCache(sessionId?)` / `onContactsUpsert()`: invalidação
 *   manual e por evento `contacts.upsert`. Como o handler do Baileys não conhece
 *   o `sessionId`, `onContactsUpsert` descarta todo o cache e marca uma
 *   invalidação "pendente" aplicada no próximo acesso.
 * - `paginate(items, { limit, offset })` / `parseNonNegativeInt(raw)`: paginação
 *   OPCIONAL retrocompatível (sem `limit` válido devolve a própria lista).
 *
 * Depende apenas de `globalDirectory` (nomes inválidos), `utils/memoryCache` e
 * `http/validationValues` (normalização pura) — sem ciclos.
 */

const globalDirectory = require('../globalDirectory');
const { createBoundedCache } = require('../utils/memoryCache');
const { toInteger } = require('../http/validationValues');

const DEFAULT_MAX_INDEX_ENTRIES = 50000;
const MAX_INDEX_ENTRIES = Math.max(
    1000,
    Number(process.env.PUSHNAME_INDEX_MAX_ENTRIES) || DEFAULT_MAX_INDEX_ENTRIES
);

const PUSHNAME_CACHE_TTL_MS = (() => {
    const n = Number(process.env.PUSHNAME_CACHE_TTL_MS);
    return Number.isFinite(n) && n >= 0 ? n : 30000;
})();

const PUSHNAME_CACHE_MAX_SESSIONS = Math.max(1, Number(process.env.PUSHNAME_CACHE_MAX_SESSIONS) || 500);

function isValidName(name) {
    return Boolean(name) && !globalDirectory.isInvalidName(name);
}

/** Índice de UMA store (`jid -> { jid, pushName, name }`), primeiro nome vence. */
function buildContactIndexForStore(store, { maxEntries = MAX_INDEX_ENTRIES } = {}) {
    const index = new Map();

    function setEntry(jid, { pushName, name } = {}) {
        if (!jid) return;
        const existing = index.get(jid);
        if (existing) {
            const nextPush = existing.pushName || (isValidName(pushName) ? pushName.trim() : null);
            const nextName = existing.name || (isValidName(name) ? name.trim() : null);
            index.set(jid, { jid, pushName: nextPush, name: nextName });
            return;
        }
        if (index.size >= maxEntries) return;
        index.set(jid, {
            jid,
            pushName: isValidName(pushName) ? pushName.trim() : null,
            name: isValidName(name) ? name.trim() : null
        });
    }

    const me = store?.sock?.authState?.creds?.me;
    if (isValidName(me?.name) && me?.id) {
        const mePhone = String(me.id).split(':')[0].split('@')[0].replace(/\D/g, '');
        if (mePhone) setEntry(`${mePhone}@s.whatsapp.net`, { pushName: me.name, name: me.name });
    }

    for (const [key, contact] of Object.entries(store?.contacts || {})) {
        const contactId = contact?.id || key;
        const jid = contactId && contactId.includes('@') ? contactId : `${key}@s.whatsapp.net`;
        setEntry(jid, { pushName: contact?.notify, name: contact?.name });
    }

    // Sempre regride da mensagem mais recente para a mais antiga.
    for (const list of Object.values(store?.messages || {})) {
        if (!Array.isArray(list)) continue;
        for (let i = list.length - 1; i >= 0; i--) {
            const msg = list[i];
            if (msg?.key?.fromMe || !isValidName(msg?.pushName)) continue;
            const jid = msg?.key?.remoteJid;
            if (jid && !jid.endsWith('@g.us') && !index.has(jid)) {
                setEntry(jid, { pushName: msg.pushName });
            }
        }
    }

    return index;
}

const pendingInvalidation = new Set();
let pushNameSessionCache = null;

function getPushNameSessionCache() {
    if (!pushNameSessionCache) {
        pushNameSessionCache = createBoundedCache({
            maxEntries: PUSHNAME_CACHE_MAX_SESSIONS,
            ttlMs: PUSHNAME_CACHE_TTL_MS
        });
    }
    return pushNameSessionCache;
}

/**
 * Índice da SESSÃO (só a `store` dela) com cache TTL curto. Invalidação pendente
 * (ainda não aplicada) descarta o cache inteiro para não guardar dado velho.
 */
function buildSessionContactIndex(sessionId, store, options = {}) {
    if (!sessionId || !store) return new Map();
    const cache = getPushNameSessionCache();
    if (pendingInvalidation.size > 0) {
        cache.clear();
        pendingInvalidation.clear();
    }
    const cacheKey = String(sessionId);
    const cached = cache.get(cacheKey);
    if (cached && cached.store === store) return cached.index;

    const index = buildContactIndexForStore(store, options);
    cache.set(cacheKey, { store, index });
    return index;
}

/** Invalida o cache de pushName (de uma sessão específica ou global). */
function invalidatePushNameCache(sessionId) {
    if (!pushNameSessionCache) return;
    if (sessionId === undefined || sessionId === null) {
        pushNameSessionCache.clear();
        pendingInvalidation.clear();
        return;
    }
    pushNameSessionCache.delete(String(sessionId));
}

/**
 * Callback do evento `contacts.upsert`: marca invalidação pendente (aplicada no
 * próximo acesso) e descarta caches vivos. Sempre retorna `true`.
 */
function onContactsUpsert() {
    pendingInvalidation.add(true);
    if (pushNameSessionCache && pushNameSessionCache.size > 0) {
        pushNameSessionCache.clear();
    }
    return true;
}

/** Extrai um inteiro não-negativo de query/body; `null` quando ausente/inválido. */
function parseNonNegativeInt(raw) {
    if (raw === null || raw === undefined || raw === '') return null;
    const n = toInteger(raw);
    return n !== null && n >= 0 ? n : null;
}

/**
 * Paginação OPCIONAL e retrocompatível. Sem `limit` válido (>0) devolve a lista
 * inteira (mesma referência, ordem preservada). Com `limit`, fatia
 * `items.slice(offset, offset + limit)`. `offset` default 0. Nunca lança.
 */
function paginate(items, { limit, offset } = {}) {
    const list = Array.isArray(items) ? items : [];
    const lim = parseNonNegativeInt(limit);
    if (!lim) return list;
    const skip = parseNonNegativeInt(offset) || 0;
    return list.slice(skip, skip + lim);
}

module.exports = {
    MAX_INDEX_ENTRIES,
    PUSHNAME_CACHE_TTL_MS,
    PUSHNAME_CACHE_MAX_SESSIONS,
    buildContactIndexForStore,
    buildSessionContactIndex,
    invalidatePushNameCache,
    onContactsUpsert,
    paginate,
    parseNonNegativeInt
};
