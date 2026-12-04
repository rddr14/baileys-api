const { isJidBroadcast, isJidNewsletter } = require('@whiskeysockets/baileys');
const path = require('path');

const BASE_DIR = path.join(__dirname, '..', '..');
const GROUP_CACHE_TTL_MS = 5 * 60 * 1000;
const STORE_SAVE_DEBOUNCE_MS = 30000;
const MAX_MESSAGES_PER_CHAT = 50;
const MAX_STATUS_MESSAGES = 300;
const STATUS_TTL_MS = 24 * 60 * 60 * 1000;
const RECONNECT_BASE_DELAY_MS = 3000;
const RECONNECT_MAX_DELAY_MS = 5 * 60 * 1000;
const RECONNECT_STABLE_MS = 60 * 1000;
const RECONNECT_MAX_ATTEMPTS = Number(process.env.RECONNECT_MAX_ATTEMPTS) || 8;
const WA_VERSION_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

// Estrutura global para guardar múltiplas sessões
const sessions = {};

// Mapa em memória para aguardar confirmação de entrega (2 checks / status >= 3)
// Chave: `${sessionId}:${messageId}` -> Valor: callback de resolução
const pendingDeliveryAcks = new Map();
const deliveredMessageIds = new Set();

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
    const entry = cache.get(jid);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
        cache.delete(jid);
        return undefined;
    }
    return entry.data;
}

function setCachedGroup(sessionId, group) {
    const cache = sessions[sessionId]?.groupCache;
    if (!cache || !group?.id) return;
    cache.set(group.id, {
        data: group,
        expiresAt: Date.now() + GROUP_CACHE_TTL_MS
    });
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
    STORE_SAVE_DEBOUNCE_MS,
    MAX_MESSAGES_PER_CHAT,
    MAX_STATUS_MESSAGES,
    STATUS_TTL_MS,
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
    normalizeUserJid,
    getPhoneVariants,
    normalizeChatTargetJid,
    unwrapBaileysMessageContent
};
