const { isJidBroadcast, isJidNewsletter } = require('@whiskeysockets/baileys');
const path = require('path');
const { createBoundedCache, createSweepTimer } = require('../utils/memoryCache');
const { getDataDir } = require('../utils/dataDir');

const BASE_DIR = getDataDir();
const GROUP_CACHE_TTL_MS = 5 * 60 * 1000;
const GROUP_CACHE_MAX_ENTRIES = Number(process.env.GROUP_CACHE_MAX_ENTRIES) || 500;
const STORE_SAVE_DEBOUNCE_MS = 30000;
const MAX_MESSAGES_PER_CHAT = 50;
const MAX_STATUS_MESSAGES = 300;
const STATUS_TTL_MS = 24 * 60 * 60 * 1000;
// P1-3: limites de memória para execução longa (PM2).
const DELIVERED_MESSAGE_IDS_MAX = 5000;
const DELIVERED_MESSAGE_IDS_TTL_MS = 2 * 60 * 1000;
const DELIVERY_ACK_MAX_PENDING = 2000;
const STATUS_RECEIPTS_MAX_KEYS = 500;
const STATUS_RECEIPTS_MAX_PER_STATUS = 1000;
const MEMORY_CACHE_SWEEP_INTERVAL_MS = 60 * 1000;
const RECONNECT_BASE_DELAY_MS = 3000;
const RECONNECT_MAX_DELAY_MS = 5 * 60 * 1000;
const RECONNECT_STABLE_MS = 60 * 1000;
const RECONNECT_MAX_ATTEMPTS = Number(process.env.RECONNECT_MAX_ATTEMPTS) || 8;
const WA_VERSION_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

// Estrutura global para guardar múltiplas sessões
const sessions = {};

// Mapas em memória para aguardar confirmação de entrega (2 checks / status >= 3).
// Chave: `${sessionId}:${messageId}` -> Valor: callback de resolução.
// P1-3: ambos os mapas são LIMITADOS (cap + TTL/LRU) para não crescerem
// indefinidamente em execuções longas. `pendingDeliveryAcks` também tem TTL
// (resolve `false` ao expirar, liberando o timer de espera).
const pendingDeliveryAcks = createBoundedCache({ maxEntries: DELIVERY_ACK_MAX_PENDING, ttlMs: 0 });
const deliveredMessageIds = createBoundedCache({
    maxEntries: DELIVERED_MESSAGE_IDS_MAX,
    ttlMs: DELIVERED_MESSAGE_IDS_TTL_MS
});

const WEBHOOKS_FILE = path.join(BASE_DIR, 'webhooks.json');
const SESSION_SETTINGS_FILE = path.join(BASE_DIR, 'session_settings.json');

function isStatusJid(jid) {
    return jid === 'status@broadcast';
}

function isIgnoredJid(jid) {
    if (!jid) return false;
    return isJidBroadcast(jid) || isJidNewsletter(jid) || isStatusJid(jid);
}

function shouldIgnoreSocketJid(jid) {
    if (isStatusJid(jid)) return false;
    return isIgnoredJid(jid);
}

function getCachedGroup(sessionId, jid) {
    const cache = sessions[sessionId]?.groupCache;
    if (!cache || !jid) return undefined;
    const now = Date.now();
    const entry = cache.get(jid);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
        cache.delete(jid);
        return undefined;
    }
    return entry.data;
}

function setCachedGroup(sessionId, group) {
    const cache = sessions[sessionId]?.groupCache;
    if (!cache || !group?.id) return;
    // LRU: sobrescrever reaproveita a posição; mover para o fim mantém o
    // grupo recém-usado longe do próximo eviction (cap `GROUP_CACHE_MAX_ENTRIES`).
    if (cache.has(group.id)) cache.delete(group.id);
    cache.set(group.id, {
        data: group,
        expiresAt: Date.now() + GROUP_CACHE_TTL_MS
    });
    while (cache.size > GROUP_CACHE_MAX_ENTRIES) {
        const oldest = cache.keys().next();
        if (oldest.done) break;
        cache.delete(oldest.value);
    }
}

// Cria o cache de grupos com limite + TTL (usado ao iniciar uma sessão).
function createGroupCache() {
    return createBoundedCache({ maxEntries: GROUP_CACHE_MAX_ENTRIES, ttlMs: GROUP_CACHE_TTL_MS });
}

function getSessionIdFromAckKey(key) {
    const raw = String(key);
    const idx = raw.indexOf(':');
    return idx === -1 ? raw : raw.slice(0, idx);
}

/** Remove entradas de ACK/entrega associadas a uma sessão (deleteSession). */
function clearSessionDeliveryState(sessionId) {
    const id = String(sessionId);
    let removed = 0;
    for (const key of Array.from(deliveredMessageIds.keys())) {
        if (getSessionIdFromAckKey(key) === id) {
            deliveredMessageIds.delete(key);
            removed += 1;
        }
    }
    for (const key of Array.from(pendingDeliveryAcks.keys())) {
        if (getSessionIdFromAckKey(key) === id) {
            const resolveFn = pendingDeliveryAcks.get(key);
            pendingDeliveryAcks.delete(key);
            try { if (typeof resolveFn === 'function') resolveFn(false); } catch (_) {}
            removed += 1;
        }
    }
    return removed;
}

/** Limpeza periódica dos mapas com TTL (timer `.unref()`, parado no shutdown). */
function sweepExpiredMemoryCaches() {
    const delivered = deliveredMessageIds.sweep();
    return { delivered };
}

let memorySweepTimer = null;

function startMemoryCacheSweep(intervalMs = MEMORY_CACHE_SWEEP_INTERVAL_MS) {
    if (memorySweepTimer) return memorySweepTimer;
    memorySweepTimer = createSweepTimer({ intervalMs, run: sweepExpiredMemoryCaches });
    return memorySweepTimer;
}

function stopMemoryCacheSweep() {
    if (!memorySweepTimer) return false;
    try { clearInterval(memorySweepTimer); } catch (_) {}
    memorySweepTimer = null;
    return true;
}

function normalizeUserJid(jid) {
    if (!jid || typeof jid !== 'string') return null;
    const [user, server] = jid.split('@');
    if (!user || !server) return null;
    return `${user.split(':')[0]}@${server}`;
}

function getPhoneVariants(phoneOrJid) {
    if (!phoneOrJid) return [];
    const raw = String(phoneOrJid);
    const clean = raw.replace(/@.*/g, '').replace(/\D/g, '');
    if (!clean) return [raw];
    const variants = new Set([clean]);
    if (clean.startsWith('55') && (clean.length === 12 || clean.length === 13)) {
        const ddd = clean.slice(2, 4);
        const suffix = clean.slice(-8);
        variants.add(`55${ddd}9${suffix}`);
        variants.add(`55${ddd}${suffix}`);
    }
    return Array.from(variants);
}

function normalizeChatTargetJid(jid) {
    if (!jid || typeof jid !== 'string') return null;
    const trimmed = jid.trim();
    if (!trimmed) return null;
    if (trimmed.includes('@')) return trimmed;
    if (trimmed.includes('-')) return `${trimmed}@g.us`;
    const clean = trimmed.replace(/\D/g, '');
    if (!clean) return null;
    return `${clean}@s.whatsapp.net`;
}

function unwrapBaileysMessageContent(message) {
    let current = message;
    for (let i = 0; i < 4 && current; i++) {
        if (current.ephemeralMessage?.message) {
            current = current.ephemeralMessage.message;
        } else if (current.viewOnceMessage?.message) {
            current = current.viewOnceMessage.message;
        } else if (current.viewOnceMessageV2?.message) {
            current = current.viewOnceMessageV2.message;
        } else if (current.viewOnceMessageV2Extension?.message) {
            current = current.viewOnceMessageV2Extension.message;
        } else if (current.documentWithCaptionMessage?.message) {
            current = current.documentWithCaptionMessage.message;
        } else {
            break;
        }
    }
    return current || {};
}

module.exports = {
    BASE_DIR,
    GROUP_CACHE_TTL_MS,
    GROUP_CACHE_MAX_ENTRIES,
    STORE_SAVE_DEBOUNCE_MS,
    MAX_MESSAGES_PER_CHAT,
    MAX_STATUS_MESSAGES,
    STATUS_TTL_MS,
    DELIVERED_MESSAGE_IDS_MAX,
    DELIVERED_MESSAGE_IDS_TTL_MS,
    DELIVERY_ACK_MAX_PENDING,
    STATUS_RECEIPTS_MAX_KEYS,
    STATUS_RECEIPTS_MAX_PER_STATUS,
    MEMORY_CACHE_SWEEP_INTERVAL_MS,
    RECONNECT_BASE_DELAY_MS,
    RECONNECT_MAX_DELAY_MS,
    RECONNECT_STABLE_MS,
    RECONNECT_MAX_ATTEMPTS,
    WA_VERSION_CACHE_TTL_MS,
    sessions,
    pendingDeliveryAcks,
    deliveredMessageIds,
    WEBHOOKS_FILE,
    SESSION_SETTINGS_FILE,
    isStatusJid,
    isIgnoredJid,
    shouldIgnoreSocketJid,
    getCachedGroup,
    setCachedGroup,
    createGroupCache,
    clearSessionDeliveryState,
    sweepExpiredMemoryCaches,
    startMemoryCacheSweep,
    stopMemoryCacheSweep,
    normalizeUserJid,
    getPhoneVariants,
    normalizeChatTargetJid,
    unwrapBaileysMessageContent
};
