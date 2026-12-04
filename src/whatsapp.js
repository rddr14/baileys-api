const {
    default: makeWASocket,
    DisconnectReason,
    fetchLatestBaileysVersion,
    downloadMediaMessage,
    makeCacheableSignalKeyStore,
    isJidBroadcast,
    isJidNewsletter,
    jidNormalizedUser,
    ALL_WA_PATCH_NAMES
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const QRCode = require('qrcode');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');
const { useSQLiteAuthState, deleteSQLiteSession, listSavedSessionIds } = require('./sqliteAuthState');
const globalDirectory = require('./globalDirectory');

const BASE_DIR = path.join(__dirname, '..');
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

const waLogger = pino({ level: process.env.WA_LOG_LEVEL || 'error' });

let cachedWaVersion = null;

/**
 * Busca e faz cache da versão mais recente do Baileys/WA Web no processo.
 */
async function getCachedBaileysVersion() {
    if (cachedWaVersion && (Date.now() - cachedWaVersion.fetchedAt) < WA_VERSION_CACHE_TTL_MS) {
        return cachedWaVersion;
    }
    try {
        const result = await fetchLatestBaileysVersion();
        cachedWaVersion = { ...result, fetchedAt: Date.now() };
        return cachedWaVersion;
    } catch (err) {
        if (cachedWaVersion) {
            console.warn(`[WA] Falha ao buscar versão mais recente (${err.message}); usando cache v${cachedWaVersion.version.join('.')}.`);
            return cachedWaVersion;
        }
        throw err;
    }
}

/**
 * Converte um statusCode numérico do DisconnectReason no nome legível do enum.
 */
function getDisconnectReasonName(statusCode) {
    if (statusCode === undefined || statusCode === null) return 'unknown';
    const key = Object.keys(DisconnectReason).find(
        (k) => Number.isNaN(Number(k)) && DisconnectReason[k] === statusCode
    );
    return key || 'unknown';
}

/**
 * Calcula o atraso de reconexão com backoff exponencial (teto 5min) e jitter de ±20%.
 */
function computeReconnectDelayMs(attempt) {
    const base = Math.min(
        RECONNECT_BASE_DELAY_MS * Math.pow(2, Math.max(0, attempt - 1)),
        RECONNECT_MAX_DELAY_MS
    );
    return Math.round(base * (0.8 + Math.random() * 0.4));
}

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

/**
 * Workaround para Baileys 7.0.0-rc14 (issue #2858 / PRs #2866 e #2883).
 *
 * Desde o fim de 2026 o WhatsApp entrega statuses de contatos como stanza de topo
 * `<status ...>` (em vez de `<message from="status@broadcast">`). O Baileys rc14 não
 * registra handler para `CB:status`, então a stanza nunca é confirmada. Efeitos:
 *   - ~50 min após conectar, o servidor encerra o stream com
 *     `<stream:error><ack class="status" .../></stream:error>` -> badSession (500);
 *   - enquanto o status está pendente, o servidor RETÉM mensagens de entrada, ou seja,
 *     a sessão fica "aberta" mas para de receber (sintoma típico em contas pessoais).
 *
 * O ack simples (sem decodificar o status) é o mesmo caminho adotado pelo whatsmeow e
 * pelas correções upstream. Se a versão instalada do Baileys já tratar `CB:status`,
 * não registramos nada para evitar ack duplicado.
 */
function installStatusStanzaAck(sock, sessionId) {
    const ws = sock?.ws;
    if (!ws || typeof ws.on !== 'function') return;
    if (typeof sock.sendMessageAck !== 'function') return;
    if (ws.listenerCount('CB:status') > 0) return;

    ws.on('CB:status', (node) => {
        Promise.resolve()
            .then(() => sock.sendMessageAck(node))
            .catch((err) => {
                console.error(`[${sessionId}] Falha ao enviar ack de <status>:`, err?.message || err);
            });
    });
    console.log(`[${sessionId}] Workaround ativo: ack de stanzas <status> (Baileys #2858).`);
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

function markMessageDelivered(sessionId, messageId) {
    if (!messageId) return;
    const key = `${sessionId}:${messageId}`;
    deliveredMessageIds.add(key);
    setTimeout(() => deliveredMessageIds.delete(key), 120000); // Limpa cache após 2 min

    if (pendingDeliveryAcks.has(key)) {
        const resolveFn = pendingDeliveryAcks.get(key);
        pendingDeliveryAcks.delete(key);
        resolveFn(true);
    }
}

/**
 * Aguarda até que o WhatsApp confirme a entrega no aparelho (status >= 3 ou receipt)
 * Retorna true se entregue dentro do timeout, ou false se expirou (possível bloqueio silencioso)
 */
function waitForDeliveryAck(sessionId, messageId, timeoutMs = 12000) {
    const key = `${sessionId}:${messageId}`;
    if (deliveredMessageIds.has(key)) {
        return Promise.resolve(true);
    }

    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            if (pendingDeliveryAcks.has(key)) {
                pendingDeliveryAcks.delete(key);
                resolve(false);
            }
        }, timeoutMs);

        pendingDeliveryAcks.set(key, (delivered) => {
            clearTimeout(timer);
            resolve(delivered);
        });
    });
}

function getWebhooks() {
    if (!fs.existsSync(WEBHOOKS_FILE)) return {};
    try { return JSON.parse(fs.readFileSync(WEBHOOKS_FILE, 'utf8')); } catch (e) { return {}; }
}

function saveWebhooks(data) {
    fs.writeFileSync(WEBHOOKS_FILE, JSON.stringify(data, null, 2));
}

function getWebhook(sessionId) {
    const entry = getWebhooks()[sessionId];
    // Suporta tanto string quanto objeto { url, secret }
    const url = entry && typeof entry === 'object' ? entry.url : entry;
    if (url) return url;

    // Fallback padrão: usado apenas quando a sessão não tem webhook próprio
    // e a função está explicitamente ativada via env.
    const fallbackEnabled = String(process.env.WEBHOOK_FALLBACK_ENABLED || '').toLowerCase() === 'true';
    const fallbackUrl = process.env.WEBHOOK_FALLBACK_URL || process.env.WEBHOOK_URL;
    if (fallbackEnabled && fallbackUrl) return fallbackUrl;

    return null;
}

function setWebhook(sessionId, url, secret, options = {}) {
    const data = getWebhooks();
    if (secret) {
        data[sessionId] = {
            url,
            secret,
            signMode: options.signMode || 'simple',
            secretHeader: options.secretHeader
        };
    } else {
        data[sessionId] = url;
    }
    saveWebhooks(data);
}

function deleteWebhook(sessionId) {
    const data = getWebhooks();
    if (data[sessionId]) {
        delete data[sessionId];
        saveWebhooks(data);
    }
}

function getSessionSettings() {
    if (!fs.existsSync(SESSION_SETTINGS_FILE)) return {};
    try {
        const settings = JSON.parse(fs.readFileSync(SESSION_SETTINGS_FILE, 'utf8'));
        if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
            return {};
        }
        return settings;
    } catch (e) {
        return {};
    }
}

function getOnlineStatus(sessionId) {
    return getSessionSettings()[sessionId]?.showOnline === true;
}

async function setOnlineStatus(sessionId, showOnline) {
    const settings = getSessionSettings();
    settings[sessionId] = { ...settings[sessionId], showOnline };
    fs.writeFileSync(SESSION_SETTINGS_FILE, JSON.stringify(settings, null, 2));

    const session = sessions[sessionId];
    if (session?.connectionStatus === 'connected' && session.sock) {
        try {
            await session.sock.sendPresenceUpdate(showOnline ? 'available' : 'unavailable');
        } catch (error) {
            throw new Error(`Preferência salva, mas falhou ao atualizar a presença atual: ${error.message}`);
        }
    }
}

// Configurações de proteção para envio de botões (Pix / 2FA)
function getButtonSettings(sessionId) {
    const sessConfig = getSessionSettings()[sessionId] || {};
    return {
        mode: sessConfig.buttonMode || process.env.BUTTONS_MODE || 'smart_fallback', // 'smart_fallback' | 'dual' | 'text_only' | 'button_only'
        fallbackTimeoutMs: Number(sessConfig.fallbackTimeoutMs) || Number(process.env.BUTTONS_FALLBACK_TIMEOUT_MS) || 12000
    };
}

function setButtonSettings(sessionId, { mode, fallbackTimeoutMs }) {
    const validModes = ['smart_fallback', 'dual', 'text_only', 'button_only'];
    const cleanMode = validModes.includes(mode) ? mode : 'smart_fallback';
    const cleanTimeout = Math.max(3000, Math.min(60000, Number(fallbackTimeoutMs) || 12000));

    const settings = getSessionSettings();
    settings[sessionId] = {
        ...settings[sessionId],
        buttonMode: cleanMode,
        fallbackTimeoutMs: cleanTimeout
    };
    fs.writeFileSync(SESSION_SETTINGS_FILE, JSON.stringify(settings, null, 2));
    return getButtonSettings(sessionId);
}

// Secret do webhook por sessão: retorna { secret, mode } ou null se não cadastrado.
// O secret pode ser persistido em webhooks.json como { url, secret } ou espelhando
// o env global. Se não houver secret cadastrado, o webhook roda sem assinatura (como hoje).
function getWebhookSecret(sessionId) {
    const data = getWebhooks();
    const entry = data[sessionId];
    if (entry && typeof entry === 'object' && entry.secret) {
        return {
            secret: entry.secret,
            mode: entry.signMode || entry.secretMode || 'simple',
            header: entry.secretHeader || process.env.WEBHOOK_SECRET_HEADER || 'x-webhook-secret'
        };
    }
    if (getWebhook(sessionId)) {
        const envSecret = process.env.WEBHOOK_SECRET;
        if (envSecret) {
            return {
                secret: envSecret,
                mode: process.env.WEBHOOK_SECRET_MODE || 'simple',
                header: process.env.WEBHOOK_SECRET_HEADER || 'x-webhook-secret'
            };
        }
    }
    return null;
}

// Gera os headers de autenticação/assinatura do webhook.
// mode 'simple': envia o secret literal (padrão Evolution API).
// mode 'hmac':   envia HMAC-SHA256 do corpo (hex) + o corpo assinado.
function buildWebhookHeaders(secretInfo, body) {
    if (!secretInfo || !secretInfo.secret) return {};
    const header = (secretInfo.header || 'x-webhook-secret').toLowerCase();
    if (secretInfo.mode === 'hmac') {
        const signature = crypto.createHmac('sha256', secretInfo.secret).update(body).digest('hex');
        return { [header]: signature };
    }
    return { [header]: secretInfo.secret };
}

// Função auxiliar para disparar os Webhooks com timeout e retry automático
async function sendWebhook(sessionId, event, data) {
    const url = getWebhook(sessionId);
    if (!url) return;

    const secretInfo = getWebhookSecret(sessionId);
    const payload = JSON.stringify({ sessionId, event, data });
    const headers = { 'Content-Type': 'application/json', ...buildWebhookHeaders(secretInfo, payload) };

    const retryDelays = [1500, 3000];
    const maxAttempts = retryDelays.length + 1;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            await axios.post(url, payload, { timeout: 10000, headers });
            console.log(`[${sessionId}] Webhook disparado com sucesso (${event}) para ${url}`);
            return;
        } catch (e) {
            const status = e.response?.status;
            const isRetryable = !e.response || status >= 500;
            if (attempt < maxAttempts && isRetryable) {
                const delayMs = retryDelays[attempt - 1];
                console.warn(`[${sessionId}] Falha ao enviar webhook (${event}) tentativa ${attempt}/${maxAttempts} para ${url}: ${e.message}. Tentando novamente em ${delayMs}ms...`);
                await new Promise((resolve) => setTimeout(resolve, delayMs));
            } else {
                console.error(`[${sessionId}] Falha ao enviar webhook para ${url}:`, e.message);
                return;
            }
        }
    }
}

// Função para carregar labels persistidos do disco
function getPersistedLabels(sessionId) {
    const file = path.join(BASE_DIR, `labels_${sessionId}.json`);
    if (!fs.existsSync(file)) return {};
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return {}; }
}

function savePersistedLabels(sessionId, labels) {
    const file = path.join(BASE_DIR, `labels_${sessionId}.json`);
    fs.writeFileSync(file, JSON.stringify(labels, null, 2));
}

function pushMessageWithLimit(store, msg) {
    const jid = msg?.key?.remoteJid;
    if (!jid || isIgnoredJid(jid)) return false;

    if (!store.messages[jid]) store.messages[jid] = [];
    const list = store.messages[jid];
    const msgId = msg.key?.id;

    if (msgId) {
        const existingIndex = list.findIndex((item) => item.key?.id === msgId);
        if (existingIndex !== -1) {
            list[existingIndex] = msg;
            return true;
        }
    }

    list.push(msg);
    if (list.length > MAX_MESSAGES_PER_CHAT) {
        list.splice(0, list.length - MAX_MESSAGES_PER_CHAT);
    }
    return true;
}

function normalizeUserJid(jid) {
    if (!jid || typeof jid !== 'string') return null;
    const [user, server] = jid.split('@');
    if (!user || !server) return null;
    return `${user.split(':')[0]}@${server}`;
}

function indexLidPair(candidates) {
    const normalized = (candidates || []).map(normalizeUserJid).filter(Boolean);
    const phoneJid = normalized.find((j) => j.endsWith('@s.whatsapp.net')) || null;
    const lidJid = normalized.find((j) => j.endsWith('@lid')) || null;
    if (phoneJid && lidJid) {
        globalDirectory.recordLidMapping(lidJid, phoneJid);
    }
    return { phoneJid, lidJid };
}

function indexGroupParticipants(participants) {
    if (!Array.isArray(participants)) return;
    for (const p of participants) {
        if (!p || typeof p !== 'object') continue;
        indexLidPair([p.id, p.phoneNumber, p.lid]);
    }
}

function extractVcardsFromMessage(message) {
    if (!message || typeof message !== 'object') return;
    const content = unwrapBaileysMessageContent(message);
    const cards = [];
    if (content.contactMessage) {
        cards.push(content.contactMessage);
    }
    if (Array.isArray(content.contactsArrayMessage?.contacts)) {
        cards.push(...content.contactsArrayMessage.contacts);
    }

    for (const card of cards) {
        const vcard = typeof card?.vcard === 'string' ? card.vcard : '';
        let rawPhone = null;
        const waidMatch = vcard.match(/waid=(\d+)/i);
        if (waidMatch) {
            rawPhone = waidMatch[1];
        } else {
            const telMatch = vcard.match(/TEL[^:]*:([+\d\s()-]+)/i);
            if (telMatch) rawPhone = telMatch[1];
        }
        const phone = globalDirectory.normalizePhone(rawPhone);
        if (!phone) continue;

        let vcardName = typeof card?.displayName === 'string' ? card.displayName.trim() : '';
        if (!vcardName && vcard) {
            const fnMatch = vcard.match(/^FN(?:;[^:]*)?:([^\r\n]+)/im);
            if (fnMatch) vcardName = fnMatch[1].trim();
        }
        if (!globalDirectory.isInvalidName(vcardName)) {
            globalDirectory.upsertIdentity({ phone, vcardName });
        }
    }
}

const CONTACT_MERGE_FIELDS = ['name', 'notify', 'verifiedName', 'lid', 'phoneNumber', 'imgUrl', 'status'];

function hasValidContactLabel(contact) {
    if (!contact) return false;
    return Boolean(
        (contact.name && !globalDirectory.isInvalidName(contact.name)) ||
        (contact.notify && !globalDirectory.isInvalidName(contact.notify)) ||
        (contact.verifiedName && !globalDirectory.isInvalidName(contact.verifiedName))
    );
}

// Mescla um contato na store de forma não-destrutiva e sincroniza com o diretório global.
function mergeContact(store, incoming, options = {}) {
    if (!store || !incoming?.id || isIgnoredJid(incoming.id) || incoming.id.endsWith('@g.us')) {
        return false;
    }

    const lid = globalDirectory.normalizeLid(incoming.lid) || globalDirectory.normalizeLid(incoming.id);
    let phone = globalDirectory.normalizePhone(incoming.phoneNumber) || globalDirectory.normalizePhone(incoming.id);
    if (!phone && lid) {
        const mapped = globalDirectory.resolvePhoneFromLid(lid);
        if (mapped?.phone) phone = mapped.phone;
    }

    const prevContact = store.contacts[incoming.id] || (phone ? store.contacts[`${phone}@s.whatsapp.net`] : null);
    const prevDir = (phone || lid) ? globalDirectory.resolveIdentity(phone || lid) : null;
    const hadPrevName = hasValidContactLabel(prevContact)
        || Boolean(prevDir?.addressbookName || prevDir?.pushName || prevDir?.verifiedName);

    let changed = false;
    const applyMerge = (key, defaultId) => {
        if (!store.contacts[key]) {
            store.contacts[key] = { id: defaultId };
            changed = true;
        }
        const target = store.contacts[key];
        for (const field of CONTACT_MERGE_FIELDS) {
            const val = incoming[field];
            if (val === undefined || val === null || val === '') continue;
            if ((field === 'name' || field === 'notify' || field === 'verifiedName') && globalDirectory.isInvalidName(val)) {
                continue;
            }
            if (target[field] !== val) {
                target[field] = val;
                changed = true;
            }
        }
    };

    applyMerge(incoming.id, incoming.id);
    if (incoming.id.endsWith('@s.whatsapp.net')) {
        const num = incoming.id.split('@')[0];
        if (num) applyMerge(num, incoming.id);
    }

    if (lid && phone) {
        globalDirectory.recordLidMapping(lid, phone);
    }
    if (phone || lid) {
        globalDirectory.upsertIdentity({
            phone,
            lid,
            addressbookName: incoming.name,
            pushName: incoming.notify,
            verifiedName: incoming.verifiedName
        });
    }

    const incomingName = !globalDirectory.isInvalidName(incoming.name) ? incoming.name.trim() : null;
    const incomingNotify = !globalDirectory.isInvalidName(incoming.notify) ? incoming.notify.trim() : null;
    const incomingVerified = !globalDirectory.isInvalidName(incoming.verifiedName) ? incoming.verifiedName.trim() : null;
    const resolvedName = incomingNotify || incomingName || incomingVerified;

    if (!options.silent && store._sessionId && !hadPrevName && phone && resolvedName) {
        sendWebhook(store._sessionId, 'contact.resolved', {
            phone,
            jid: `${phone}@s.whatsapp.net`,
            lid: lid || prevDir?.lid || null,
            name: incomingName || incomingNotify || incomingVerified,
            pushName: incomingNotify || incomingName || incomingVerified
        });
    }

    return changed;
}

// Salva o pushName (nome público do WhatsApp) do remetente em store.contacts[].notify e no diretório global.
// Funciona para chats privados e grupos. NUNCA altera contact.name (nome da agenda).
function rememberPushName(store, msg, options = {}) {
    const remoteJid = msg?.key?.remoteJid || '';
    if (!remoteJid || isIgnoredJid(remoteJid)) return false;

    const candidates = remoteJid.endsWith('@g.us')
        ? [msg.key?.participant, msg.key?.participantAlt]
        : [remoteJid, msg.key?.remoteJidAlt];

    // Sempre registra o par LID <-> PN quando presente, mesmo sem pushName ou quando fromMe=true
    const { phoneJid, lidJid } = indexLidPair(candidates);

    // Extrai eventuais vCards compartilhados na mensagem
    if (msg?.message) {
        extractVcardsFromMessage(msg.message);
    }

    if (msg?.key?.fromMe) return false;

    const rawPushName = typeof msg?.pushName === 'string' ? msg.pushName.trim() : '';
    const rawVerifiedBiz = typeof msg?.verifiedBizName === 'string' ? msg.verifiedBizName.trim() : '';
    const pushName = !globalDirectory.isInvalidName(rawPushName) ? rawPushName : '';
    const verifiedBizName = !globalDirectory.isInvalidName(rawVerifiedBiz) ? rawVerifiedBiz : '';

    if (!pushName && !verifiedBizName) return false;
    if (!phoneJid && !lidJid) return false;

    const cleanPhone = globalDirectory.normalizePhone(phoneJid)
        || (lidJid ? globalDirectory.resolvePhoneFromLid(lidJid)?.phone || null : null);
    const resolvedPhoneJid = cleanPhone ? `${cleanPhone}@s.whatsapp.net` : phoneJid;

    const prevPhoneContact = resolvedPhoneJid ? store.contacts?.[resolvedPhoneJid] : null;
    const prevLidContact = lidJid ? store.contacts?.[lidJid] : null;
    const prevDir = (cleanPhone || lidJid) ? globalDirectory.resolveIdentity(cleanPhone || lidJid) : null;
    const hadPrevName = hasValidContactLabel(prevPhoneContact)
        || hasValidContactLabel(prevLidContact)
        || Boolean(prevDir?.addressbookName || prevDir?.pushName || prevDir?.verifiedName);

    let changed = false;
    const apply = (key, idJid) => {
        if (!store.contacts[key]) {
            store.contacts[key] = { id: idJid };
            changed = true;
        }
        const c = store.contacts[key];
        if (pushName && c.notify !== pushName) {
            c.notify = pushName;
            changed = true;
        }
        if (verifiedBizName && c.verifiedName !== verifiedBizName) {
            c.verifiedName = verifiedBizName;
            changed = true;
        }
        if (resolvedPhoneJid && lidJid) {
            if (!c.lid) { c.lid = lidJid; changed = true; }
            if (!c.phoneNumber) { c.phoneNumber = resolvedPhoneJid; changed = true; }
        }
    };

    if (resolvedPhoneJid) {
        apply(resolvedPhoneJid, resolvedPhoneJid);
        const num = resolvedPhoneJid.split('@')[0];
        if (num) apply(num, resolvedPhoneJid);
    }
    if (lidJid) apply(lidJid, lidJid);

    globalDirectory.upsertIdentity({
        phone: resolvedPhoneJid,
        lid: lidJid,
        pushName: pushName || null,
        verifiedName: verifiedBizName || null,
        isBusiness: Boolean(verifiedBizName)
    });

    const resolvedName = pushName || verifiedBizName;
    if (!options.silent && store._sessionId && !hadPrevName && cleanPhone && resolvedName) {
        sendWebhook(store._sessionId, 'contact.resolved', {
            phone: cleanPhone,
            jid: resolvedPhoneJid,
            lid: lidJid || prevDir?.lid || null,
            name: resolvedName,
            pushName: resolvedName
        });
    }

    return changed;
}

function pruneStatuses(store) {
    if (!store || !Array.isArray(store.statuses)) return;
    const cutoffSec = Math.floor((Date.now() - STATUS_TTL_MS) / 1000);
    store.statuses = store.statuses.filter((entry) => !entry.timestamp || entry.timestamp >= cutoffSec);
    if (store.statuses.length > MAX_STATUS_MESSAGES) {
        store.statuses = store.statuses.slice(store.statuses.length - MAX_STATUS_MESSAGES);
    }
}

function normalizeStatusTimestamp(rawTs) {
    let ts = rawTs;
    if (ts && typeof ts === 'object' && typeof ts.low === 'number') {
        ts = ts.low;
    }
    ts = Number(ts) || Math.floor(Date.now() / 1000);
    if (ts > 10000000000) {
        ts = Math.floor(ts / 1000);
    }
    return ts;
}

function recordStatusMessage(store, msg) {
    if (!store || !msg?.key?.id || !isStatusJid(msg.key?.remoteJid)) return false;
    if (!Array.isArray(store.statuses)) store.statuses = [];

    const content = unwrapBaileysMessageContent(msg.message);
    if (content?.protocolMessage?.type === 0 && content?.protocolMessage?.key?.id) {
        const revokedId = content.protocolMessage.key.id;
        store.statuses = store.statuses.filter((entry) => entry.id !== revokedId);
        return true;
    }

    let type = 'unknown';
    let text = null;
    let caption = null;
    let mimetype = null;
    let backgroundArgb = null;
    let font = null;
    let seconds = null;

    if (typeof content.conversation === 'string') {
        type = 'text';
        text = content.conversation;
    } else if (content.extendedTextMessage) {
        type = 'text';
        text = content.extendedTextMessage.text || '';
        backgroundArgb = content.extendedTextMessage.backgroundArgb ?? null;
        font = content.extendedTextMessage.font ?? null;
    } else if (content.imageMessage) {
        type = 'image';
        caption = content.imageMessage.caption || null;
        mimetype = content.imageMessage.mimetype || 'image/jpeg';
    } else if (content.videoMessage) {
        type = 'video';
        caption = content.videoMessage.caption || null;
        mimetype = content.videoMessage.mimetype || 'video/mp4';
        seconds = content.videoMessage.seconds ?? null;
    } else if (content.audioMessage) {
        type = 'audio';
        mimetype = content.audioMessage.mimetype || 'audio/ogg';
        seconds = content.audioMessage.seconds ?? null;
        backgroundArgb = content.audioMessage.backgroundArgb ?? null;
    }

    const participant = normalizeUserJid(msg.key?.participant || msg.key?.participantAlt || msg.participant || '') || null;
    const entry = {
        id: msg.key.id,
        participant,
        fromMe: Boolean(msg.key?.fromMe),
        pushName: msg.pushName || null,
        timestamp: normalizeStatusTimestamp(msg.messageTimestamp),
        type,
        text,
        caption,
        mimetype,
        backgroundArgb,
        font,
        seconds,
        raw: msg
    };

    const existingIdx = store.statuses.findIndex((item) => item.id === entry.id);
    if (existingIdx !== -1) {
        store.statuses[existingIdx] = entry;
    } else {
        store.statuses.push(entry);
    }
    pruneStatuses(store);
    return true;
}

// Inicializa a store (memória local com snapshot leve em SQLite) para uma sessão específica
function createStore(sessionId, authDb) {
    const snapshot = authDb ? authDb.loadStoreSnapshot() : { chats: {}, contacts: {}, messages: {} };

    for (const jid of Object.keys(snapshot.messages || {})) {
        const list = snapshot.messages[jid];
        if (Array.isArray(list) && list.length > MAX_MESSAGES_PER_CHAT) {
            list.splice(0, list.length - MAX_MESSAGES_PER_CHAT);
        }
    }

    let dirty = false;
    let saveTimer = null;

    const store = {
        _sessionId: sessionId,
        chats: snapshot.chats || {},
        contacts: snapshot.contacts || {},
        messages: snapshot.messages || {},
        statuses: [],
        statusReceipts: {},
        labels: getPersistedLabels(sessionId),
        labelAssocs: {},
        flushSave: () => {
            if (saveTimer) {
                clearTimeout(saveTimer);
                saveTimer = null;
            }
            if (!dirty || !authDb) return;
            dirty = false;
            try {
                authDb.saveStoreSnapshot(store);
            } catch (err) {
                console.error(`[${sessionId}] Falha ao persistir snapshot da store:`, err.message);
            }
        },
        scheduleStoreSave: () => {
            dirty = true;
            if (saveTimer || !authDb) return;
            saveTimer = setTimeout(() => {
                saveTimer = null;
                if (!dirty) return;
                dirty = false;
                try {
                    authDb.saveStoreSnapshot(store);
                } catch (err) {
                    console.error(`[${sessionId}] Falha ao persistir snapshot da store:`, err.message);
                }
            }, STORE_SAVE_DEBOUNCE_MS);
            if (typeof saveTimer.unref === 'function') {
                saveTimer.unref();
            }
        },
        bind: (ev) => {
            ev.on('messaging-history.set', ({ chats, contacts, messages, lidPnMappings }) => {
                let changed = false;
                for (const m of (lidPnMappings || [])) {
                    if (m) {
                        globalDirectory.recordLidMapping(m.lid || m.lidJid, m.pn || m.pnJid || m.phoneNumber);
                    }
                }
                for (const chat of (chats || [])) {
                    if (chat?.id && !isIgnoredJid(chat.id)) {
                        store.chats[chat.id] = chat;
                        changed = true;
                    }
                }
                for (const contact of (contacts || [])) {
                    if (mergeContact(store, contact)) {
                        changed = true;
                    }
                }
                for (const msg of (messages || [])) {
                    if (pushMessageWithLimit(store, msg)) {
                        changed = true;
                    }
                    if (rememberPushName(store, msg)) {
                        changed = true;
                    }
                }
                if (changed) store.scheduleStoreSave();
            });

            ev.on('messages.upsert', async (m) => {
                const allMessages = Array.isArray(m?.messages) ? m.messages : [];
                const statusMessages = [];
                const regularMessages = [];

                for (const msg of allMessages) {
                    try {
                        const rj = msg?.key?.remoteJid;
                        const fm = msg?.key?.fromMe;
                        const txt = msg?.message?.conversation || msg?.message?.extendedTextMessage?.text || Object.keys(msg?.message || {})[0] || '';
                        console.log(`[${sessionId}][DEBUG-RECV] fromMe=${fm} remoteJid=${rj} pushName=${msg?.pushName || ''} text=${JSON.stringify(txt)}`);
                    } catch (_) {}
                    if (isStatusJid(msg?.key?.remoteJid)) {
                        statusMessages.push(msg);
                    } else {
                        regularMessages.push(msg);
                    }
                }

                if (statusMessages.length > 0) {
                    for (const sMsg of statusMessages) {
                        recordStatusMessage(store, sMsg);
                    }
                    sendWebhook(sessionId, 'status.upsert', { type: m.type, messages: statusMessages });
                }

                if (regularMessages.length === 0) {
                    return;
                }

                sendWebhook(sessionId, 'messages.upsert', { ...m, messages: regularMessages });
                let changed = false;

                for (const msg of regularMessages) {
                    const jid = msg.key?.remoteJid;
                    if (!jid || isIgnoredJid(jid)) continue;

                    if (pushMessageWithLimit(store, msg)) {
                        changed = true;
                    }

                    if (rememberPushName(store, msg)) {
                        changed = true;
                    }
                }

                if (changed) store.scheduleStoreSave();
            });

            ev.on('messages.update', (m) => {
                sendWebhook(sessionId, 'messages.update', m);
                let changed = false;
                for (const update of (m || [])) {
                    const jid = update.key?.remoteJid;
                    const msgId = update.key?.id;
                    const status = update.update?.status;

                    // Status 3 = DELIVERY_ACK (2 checks), 4 = READ, 5 = PLAYED
                    if (msgId && typeof status === 'number' && status >= 3) {
                        markMessageDelivered(sessionId, msgId);
                    }

                    if (jid && store.messages[jid]) {
                        const index = store.messages[jid].findIndex(msg => msg.key?.id === msgId);
                        if (index !== -1) {
                            Object.assign(store.messages[jid][index], update.update);
                            changed = true;
                        }
                    }
                }
                if (changed) store.scheduleStoreSave();
            });

            ev.on('messages.reaction', (reactions) => {
                for (const r of (reactions || [])) {
                    const keys = [r?.key, r?.reaction?.key];
                    for (const k of keys) {
                        if (!k) continue;
                        const candidates = k.remoteJid?.endsWith('@g.us')
                            ? [k.participant, k.participantAlt]
                            : [k.remoteJid, k.remoteJidAlt, k.participant, k.participantAlt];
                        indexLidPair(candidates);
                    }
                }
            });

            ev.on('message-receipt.update', (m) => {
                sendWebhook(sessionId, 'message-receipt.update', m);
                for (const item of (m || [])) {
                    if (item?.key?.id) {
                        markMessageDelivered(sessionId, item.key.id);
                    }
                    if (isStatusJid(item?.key?.remoteJid) && item?.key?.id) {
                        const msgId = item.key.id;
                        const userJid = normalizeUserJid(item.receipt?.userJid || item.key?.participant || '') || item.receipt?.userJid || null;
                        if (userJid) {
                            if (!store.statusReceipts[msgId]) store.statusReceipts[msgId] = [];
                            const list = store.statusReceipts[msgId];
                            const receiptEntry = {
                                userJid,
                                receiptTimestamp: item.receipt?.receiptTimestamp ?? null,
                                readTimestamp: item.receipt?.readTimestamp ?? null
                            };
                            const idx = list.findIndex((r) => r.userJid === userJid);
                            if (idx !== -1) {
                                list[idx] = {
                                    userJid,
                                    receiptTimestamp: receiptEntry.receiptTimestamp ?? list[idx].receiptTimestamp,
                                    readTimestamp: receiptEntry.readTimestamp ?? list[idx].readTimestamp
                                };
                            } else {
                                list.push(receiptEntry);
                            }
                        }
                        sendWebhook(sessionId, 'status.receipt', item);
                    }
                }
            });

            ev.on('labels.edit', (label) => {
                if (label.deleted) {
                    delete store.labels[label.id];
                } else {
                    store.labels[label.id] = label;
                }
                savePersistedLabels(sessionId, store.labels);
                sendWebhook(sessionId, 'labels.edit', label);
                console.log(`[${sessionId}] Label atualizado:`, label.name);
            });

            ev.on('labels.association', ({ type, association }) => {
                const jid = association?.chatId || association?.messageId;
                if (jid && association) {
                    if (type === 'add') {
                        if (!store.labelAssocs[jid]) store.labelAssocs[jid] = [];
                        if (!store.labelAssocs[jid].includes(association.labelId)) {
                            store.labelAssocs[jid].push(association.labelId);
                        }
                    } else {
                        if (store.labelAssocs[jid]) {
                            store.labelAssocs[jid] = store.labelAssocs[jid].filter(id => id !== association.labelId);
                        }
                    }
                    sendWebhook(sessionId, 'labels.association', {
                        type,
                        association,
                        chatId: jid,
                        labelId: association.labelId,
                        labelName: store.labels?.[association.labelId]?.name || ''
                    });
                }
            });

            ev.on('chats.upsert', (newChats) => {
                let changed = false;
                for (const chat of (newChats || [])) {
                    if (chat?.id && !isIgnoredJid(chat.id)) {
                        store.chats[chat.id] = chat;
                        changed = true;
                    }
                }
                if (changed) store.scheduleStoreSave();
            });

            ev.on('chats.update', (updates) => {
                let changed = false;
                for (const update of (updates || [])) {
                    if (update?.id && store.chats[update.id]) {
                        Object.assign(store.chats[update.id], update);
                        changed = true;
                    }
                }
                if (changed) store.scheduleStoreSave();
            });

            ev.on('contacts.upsert', (newContacts) => {
                let changed = false;
                for (const contact of (newContacts || [])) {
                    if (mergeContact(store, contact)) {
                        changed = true;
                    }
                }
                if (changed) store.scheduleStoreSave();
            });

            ev.on('contacts.update', (updates) => {
                let changed = false;
                for (const update of (updates || [])) {
                    if (mergeContact(store, update)) {
                        changed = true;
                    }
                }
                if (changed) store.scheduleStoreSave();
            });

            ev.on('lid-mapping.update', (mappings) => {
                const list = Array.isArray(mappings) ? mappings : [mappings];
                for (const m of list) {
                    if (m) {
                        globalDirectory.recordLidMapping(m.lid || m.lidJid, m.pn || m.pnJid || m.phoneNumber);
                    }
                }
            });

            ev.on('groups.upsert', (groups) => {
                for (const group of (groups || [])) {
                    setCachedGroup(sessionId, group);
                    indexGroupParticipants(group?.participants);
                }
            });

            ev.on('groups.update', (updates) => {
                for (const update of (updates || [])) {
                    if (!update?.id) continue;
                    const cached = getCachedGroup(sessionId, update.id);
                    if (cached) {
                        setCachedGroup(sessionId, { ...cached, ...update });
                    }
                    indexGroupParticipants(update?.participants);
                }
            });

            ev.on('group-participants.update', ({ participants }) => {
                indexGroupParticipants(participants);
            });
        }
    };

    // Backfill: sincroniza contatos já salvos na sessão para o diretório global
    const seenContactIds = new Set();
    let contactsSynced = 0;
    for (const c of Object.values(store.contacts || {})) {
        if (!c?.id || seenContactIds.has(c.id)) continue;
        seenContactIds.add(c.id);
        mergeContact(store, c, { silent: true });
        contactsSynced++;
    }

    // Backfill: extrai pushNames, vCards e mapeamentos LID<->PN das mensagens já persistidas (inclusive grupos)
    let backfilled = 0;
    for (const list of Object.values(store.messages || {})) {
        if (!Array.isArray(list)) continue;
        for (const msg of list) {
            if (rememberPushName(store, msg, { silent: true })) backfilled++;
        }
    }
    if (backfilled > 0 || contactsSynced > 0) {
        console.log(`[${sessionId}] Backfill: ${contactsSynced} contato(s) sincronizados e ${backfilled} pushName(s) atualizados a partir do histórico.`);
        if (backfilled > 0) store.scheduleStoreSave();
    }

    return store;
}

// Inicializa a conexão de uma sessão
async function connectToWhatsApp(sessionId, options = {}) {
    if (!sessionId) throw new Error('Session ID é obrigatório');

    const isReconnect = Boolean(options?.isReconnect);
    const existing = sessions[sessionId];
    if (existing?.connectionStatus === 'connected') {
        return existing.sock;
    }
    if (existing?.isConnecting) {
        return existing.sock;
    }

    if (existing?.reconnectTimer) {
        clearTimeout(existing.reconnectTimer);
        existing.reconnectTimer = null;
    }
    if (existing?.stableTimer) {
        clearTimeout(existing.stableTimer);
        existing.stableTimer = null;
    }

    sessions[sessionId] = {
        sock: null,
        store: existing?.store || null,
        authDb: existing?.authDb || null,
        groupCache: existing?.groupCache || new Map(),
        qrCodeUrl: null,
        connectionStatus: 'connecting',
        isConnecting: true,
        reconnectTimer: null,
        stableTimer: null,
        reconnectAttempts: isReconnect ? (existing?.reconnectAttempts || 0) : 0,
        lastDisconnectCode: existing?.lastDisconnectCode ?? null,
        lastDisconnectReason: existing?.lastDisconnectReason ?? null
    };

    try {
        if (existing?.store?.flushSave) {
            existing.store.flushSave();
        }
        if (existing?.sock) {
            try { existing.sock.ev?.removeAllListeners(); } catch (_) {}
            try { existing.sock.ws?.close(); } catch (_) {}
        }
        if (existing?.authDb?.closeDb) {
            existing.authDb.closeDb();
        }

        const authDb = await useSQLiteAuthState(sessionId, BASE_DIR);
        const { state, saveCreds } = authDb;
        const { version, isLatest } = await getCachedBaileysVersion();

        console.log(`[${sessionId}] Using WA v${version.join('.')}, isLatest: ${isLatest}`);

        const store = createStore(sessionId, authDb);
        sessions[sessionId].authDb = authDb;
        sessions[sessionId].store = store;

        const sock = makeWASocket({
            version,
            logger: waLogger,
            printQRInTerminal: false,
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, waLogger)
            },
            syncFullHistory: false,
            markOnlineOnConnect: false,
            connectTimeoutMs: 30000,
            keepAliveIntervalMs: 30000,
            retryRequestDelayMs: 350,
            maxMsgRetryCount: 4,
            browser: ['Baileys API (Ubuntu)', 'Chrome', '10.0'],
            shouldIgnoreJid: (jid) => shouldIgnoreSocketJid(jid),
            cachedGroupMetadata: async (jid) => getCachedGroup(sessionId, jid),
            getMessage: async (key) => {
                const currentStore = sessions[sessionId]?.store;
                if (!currentStore || !key?.remoteJid || !key?.id) return undefined;
                const list = currentStore.messages[key.remoteJid];
                if (!list) return undefined;
                const found = list.find((m) => m.key?.id === key.id);
                return found?.message || undefined;
            }
        });

        sessions[sessionId].sock = sock;
        installStatusStanzaAck(sock, sessionId);
        store.bind(sock.ev);

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;
            const currentSession = sessions[sessionId];
            if (!currentSession || (currentSession.sock && currentSession.sock !== sock)) return;

            if (connection || qr) {
                sendWebhook(sessionId, 'connection.update', update);
            }

            if (qr) {
                currentSession.isConnecting = false;
                currentSession.qrCodeUrl = await QRCode.toDataURL(qr);
                currentSession.connectionStatus = 'qr_ready';
                console.log(`[${sessionId}] QR Code gerado, aguardando scan...`);
            }

            if (connection === 'close') {
                currentSession.isConnecting = false;
                if (currentSession.stableTimer) {
                    clearTimeout(currentSession.stableTimer);
                    currentSession.stableTimer = null;
                }

                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const reasonName = getDisconnectReasonName(statusCode);
                const errorMsg = lastDisconnect?.error?.message || '-';
                currentSession.lastDisconnectCode = statusCode ?? null;
                currentSession.lastDisconnectReason = reasonName;

                const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
                console.log(`[${new Date().toISOString()}] [${sessionId}] Conexão fechada. statusCode=${statusCode ?? 'none'} (${reasonName}) msg=${errorMsg} reconectar=${shouldReconnect} tentativas=${currentSession.reconnectAttempts}`);

                if (shouldReconnect) {
                    currentSession.reconnectAttempts = (currentSession.reconnectAttempts || 0) + 1;
                    if (currentSession.reconnectAttempts > RECONNECT_MAX_ATTEMPTS) {
                        currentSession.connectionStatus = 'paused';
                        console.error(`[${new Date().toISOString()}] [${sessionId}] Reconexão pausada após ${RECONNECT_MAX_ATTEMPTS} tentativas consecutivas sem estabilidade (último motivo: ${statusCode ?? 'none'} ${reasonName}). Chame /api/${sessionId}/start para retomar.`);
                    } else if (!currentSession.reconnectTimer) {
                        const delayMs = computeReconnectDelayMs(currentSession.reconnectAttempts);
                        currentSession.connectionStatus = 'reconnecting';
                        console.log(`[${new Date().toISOString()}] [${sessionId}] Agendando reconexão #${currentSession.reconnectAttempts}/${RECONNECT_MAX_ATTEMPTS} em ${delayMs}ms...`);
                        currentSession.reconnectTimer = setTimeout(() => {
                            if (sessions[sessionId]) {
                                sessions[sessionId].reconnectTimer = null;
                            }
                            connectToWhatsApp(sessionId, { isReconnect: true }).catch((err) => {
                                console.error(`[${sessionId}] Falha na reconexão automática:`, err.message);
                            });
                        }, delayMs);
                    }
                } else {
                    console.log(`[${sessionId}] Dispositivo deslogado pelo WhatsApp. Limpando credenciais...`);
                    resetSession(sessionId).catch(err => console.error('Erro ao limpar sessão:', err));
                }
            } else if (connection === 'open') {
                currentSession.isConnecting = false;
                console.log(`[${sessionId}] Conexão estabelecida com sucesso!`);
                currentSession.connectionStatus = 'connected';
                currentSession.qrCodeUrl = null;
                if (currentSession.stableTimer) {
                    clearTimeout(currentSession.stableTimer);
                }
                currentSession.stableTimer = setTimeout(() => {
                    if (sessions[sessionId]?.sock === sock && sessions[sessionId]?.connectionStatus === 'connected') {
                        sessions[sessionId].reconnectAttempts = 0;
                        sessions[sessionId].stableTimer = null;
                    }
                }, RECONNECT_STABLE_MS);
                if (getOnlineStatus(sessionId)) {
                    try {
                        await sock.sendPresenceUpdate('available');
                    } catch (error) {
                        console.error(`[${sessionId}] Falha ao aplicar status online configurado:`, error.message);
                    }
                }
            }
        });

        return sock;
    } catch (error) {
        if (sessions[sessionId]) {
            sessions[sessionId].isConnecting = false;
            sessions[sessionId].connectionStatus = 'disconnected';
        }
        throw error;
    }
}

function getSocket(sessionId) {
    if (!sessions[sessionId] || !sessions[sessionId].sock) {
        throw new Error(`Sessão ${sessionId} não iniciada`);
    }
    return sessions[sessionId].sock;
}

function getStatus(sessionId) {
    if (!sessions[sessionId]) return 'not_found';
    return sessions[sessionId].connectionStatus;
}

function getQrCode(sessionId) {
    if (!sessions[sessionId]) return null;
    return sessions[sessionId].qrCodeUrl;
}

function getStore(sessionId) {
    if (!sessions[sessionId]) return null;
    return sessions[sessionId].store;
}

function getSavedSessionIds() {
    return listSavedSessionIds(BASE_DIR);
}

function getAllSessions() {
    const list = [];
    const webhooks = getWebhooks();

    const knownSessions = new Set([
        ...Object.keys(sessions),
        ...getSavedSessionIds()
    ]);

    for (const id of knownSessions) {
        const sess = sessions[id];
        const creds = sess?.sock?.authState?.creds;
        const me = creds?.me;
        const btnSettings = getButtonSettings(id);

        list.push({
            sessionId: id,
            status: sess ? sess.connectionStatus : 'offline',
            name: me?.name || null,
            phone: me?.id ? me.id.split(':')[0].split('@')[0] : null,
            platform: creds?.platform || null,
            webhookUrl: webhooks[id] || null,
            buttonMode: btnSettings.mode,
            reconnectAttempts: sess?.reconnectAttempts || 0,
            lastDisconnectReason: sess?.lastDisconnectReason || null
        });
    }
    return list;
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

function findChatMessagesByPhone(sessionId, phoneOrJid) {
    const store = getStore(sessionId);
    if (!store || !store.messages) return [];

    if (!phoneOrJid) {
        const all = [];
        for (const j in store.messages) {
            all.push(...(store.messages[j] || []));
        }
        return all;
    }

    const rawStr = String(phoneOrJid);
    const variants = new Set(getPhoneVariants(rawStr));
    const collected = [];
    const seenIds = new Set();

    const addIfMatch = (msg) => {
        const id = msg?.key?.id;
        if (id && seenIds.has(id)) return;
        if (id) seenIds.add(id);
        collected.push(msg);
    };

    for (const [jidKey, list] of Object.entries(store.messages)) {
        const jidClean = jidKey.replace(/@.*/g, '').replace(/\D/g, '');
        const keyMatches = jidKey === rawStr || (jidClean && variants.has(jidClean));

        for (const msg of (list || [])) {
            if (keyMatches) {
                addIfMatch(msg);
                continue;
            }
            const alt = msg?.key?.remoteJidAlt || '';
            const altClean = alt.replace(/@.*/g, '').replace(/\D/g, '');
            if (alt && (alt === rawStr || (altClean && variants.has(altClean)))) {
                addIfMatch(msg);
            }
        }
    }

    return collected;
}

function findMessageById(sessionId, messageId) {
    const store = getStore(sessionId);
    if (!store || !store.messages || !messageId) {
        return null;
    }

    for (const jid in store.messages) {
        const found = (store.messages[jid] || []).find(m => m.key?.id === messageId);
        if (found) return found;
    }

    if (Array.isArray(store.statuses)) {
        const statusEntry = store.statuses.find(s => s.id === messageId);
        if (statusEntry?.raw) return statusEntry.raw;
    }

    return null;
}

function getMessageMetadata(sessionId, messageId) {
    const store = getStore(sessionId);
    if (!store || !store.messages || !messageId) {
        return { mimetype: null, fileName: null };
    }

    let targetMsg = null;
    for (const jid in store.messages) {
        targetMsg = (store.messages[jid] || []).find(m => m.key?.id === messageId);
        if (targetMsg) break;
    }

    if (!targetMsg && Array.isArray(store.statuses)) {
        const statusEntry = store.statuses.find(s => s.id === messageId);
        if (statusEntry?.raw) targetMsg = statusEntry.raw;
    }

    if (!targetMsg || !targetMsg.message) {
        return { mimetype: null, fileName: null };
    }

    const content = unwrapBaileysMessageContent(targetMsg.message);
    if (content.imageMessage) {
        return {
            mimetype: content.imageMessage.mimetype || 'image/jpeg',
            fileName: null
        };
    }
    if (content.videoMessage) {
        return {
            mimetype: content.videoMessage.mimetype || 'video/mp4',
            fileName: null
        };
    }
    if (content.audioMessage) {
        return {
            mimetype: content.audioMessage.mimetype || 'audio/ogg',
            fileName: null
        };
    }
    if (content.documentMessage) {
        return {
            mimetype: content.documentMessage.mimetype || 'application/octet-stream',
            fileName: content.documentMessage.fileName || content.documentMessage.title || 'documento'
        };
    }
    if (content.stickerMessage) {
        return {
            mimetype: content.stickerMessage.mimetype || 'image/webp',
            fileName: 'sticker.webp'
        };
    }

    return { mimetype: null, fileName: null };
}

async function downloadMedia(sessionId, messageId) {
    if (!sessions[sessionId]) throw new Error(`Sessão ${sessionId} não encontrada.`);

    const store = sessions[sessionId].store;
    let msg = null;

    for (const jid in store.messages) {
        msg = store.messages[jid].find(m => m.key.id === messageId);
        if (msg) break;
    }

    if (!msg && Array.isArray(store.statuses)) {
        const statusEntry = store.statuses.find(s => s.id === messageId);
        if (statusEntry?.raw) msg = statusEntry.raw;
    }

    if (!msg) throw new Error('Mensagem não encontrada na memória (pode ter expirado).');

    const buffer = await downloadMediaMessage(
        msg,
        'buffer',
        { },
        { logger: pino({ level: 'silent' }), reuploadRequest: sessions[sessionId].sock.updateMediaMessage }
    );
    return buffer;
}

async function logout(sessionId) {
    if (sessions[sessionId] && sessions[sessionId].sock) {
        await sessions[sessionId].sock.logout();
        sessions[sessionId].connectionStatus = 'disconnected';
    }
}

async function resetSession(sessionId) {
    const sess = sessions[sessionId];
    if (sess?.reconnectTimer) {
        clearTimeout(sess.reconnectTimer);
        sess.reconnectTimer = null;
    }
    if (sess?.stableTimer) {
        clearTimeout(sess.stableTimer);
        sess.stableTimer = null;
    }
    if (sess?.store?.flushSave) {
        sess.store.flushSave();
    }

    try {
        await logout(sessionId);
    } catch (_) {}

    if (sess?.sock) {
        try { sess.sock.ev?.removeAllListeners(); } catch (_) {}
        try { sess.sock.ws?.close(); } catch (_) {}
    }
    if (sess?.authDb?.closeDb) {
        sess.authDb.closeDb();
    }

    deleteSQLiteSession(sessionId, BASE_DIR);
    delete sessions[sessionId];
}

let isShuttingDown = false;
function gracefulShutdown(signal) {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`Recebido ${signal}. Salvando stores e fechando bancos SQLite...`);
    for (const [id, sess] of Object.entries(sessions)) {
        try {
            if (sess.reconnectTimer) {
                clearTimeout(sess.reconnectTimer);
                sess.reconnectTimer = null;
            }
            if (sess.stableTimer) {
                clearTimeout(sess.stableTimer);
                sess.stableTimer = null;
            }
            if (sess.store?.flushSave) {
                sess.store.flushSave();
            }
            if (sess.authDb?.closeDb) {
                sess.authDb.closeDb();
            }
        } catch (err) {
            console.error(`[${id}] Erro ao fechar sessão no shutdown:`, err.message);
        }
    }
    process.exit(0);
}

process.once('SIGINT', () => gracefulShutdown('SIGINT'));
process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));

async function resyncSessionContacts(sessionId) {
    const sock = getSocket(sessionId);
    if (sock && typeof sock.resyncAppState === 'function') {
        await sock.resyncAppState(ALL_WA_PATCH_NAMES, false);
        return { success: true, message: 'Ressincronização de AppState/contatos disparada.' };
    }
    return { success: false, message: 'Socket não suporta resyncAppState.' };
}

function updateContact(sessionId, { number, name, pushName }) {
    const store = getStore(sessionId);
    const cleanNumber = String(number).replace(/[^0-9]/g, '');
    const jid = number.includes('@') ? number : `${cleanNumber}@s.whatsapp.net`;

    if (!store.contacts[jid]) {
        store.contacts[jid] = { id: jid };
    }
    if (name !== undefined) store.contacts[jid].name = name;
    if (pushName !== undefined) store.contacts[jid].notify = pushName;

    if (cleanNumber) {
        if (!store.contacts[cleanNumber]) store.contacts[cleanNumber] = { id: jid };
        if (name !== undefined) store.contacts[cleanNumber].name = name;
        if (pushName !== undefined) store.contacts[cleanNumber].notify = pushName;
    }

    if (store.chats[jid] && name) {
        store.chats[jid].name = name;
    }

    if (store.scheduleStoreSave) {
        store.scheduleStoreSave();
    }

    return store.contacts[jid];
}

function findGlobalPushName(phoneOrJidOrLid, excludeSessionId = null) {
    if (!phoneOrJidOrLid) return null;

    const resolved = globalDirectory.resolveIdentity(phoneOrJidOrLid);
    if (resolved?.pushName || resolved?.name) {
        return resolved.pushName || resolved.name;
    }

    const rawStr = String(phoneOrJidOrLid);
    if (rawStr.includes('@lid')) {
        const lidKey = globalDirectory.normalizeLid(rawStr) || rawStr;
        for (const [sessId, sess] of Object.entries(sessions)) {
            if (sessId === excludeSessionId) continue;
            const c = sess?.store?.contacts?.[lidKey];
            if (c?.notify && !globalDirectory.isInvalidName(c.notify)) return c.notify;
            if (c?.name && !globalDirectory.isInvalidName(c.name)) return c.name;
        }
        return null;
    }

    const cleanNumber = rawStr.replace(/@.*/g, '').replace(/[^0-9]/g, '');
    if (!cleanNumber) return null;
    const jid = `${cleanNumber}@s.whatsapp.net`;
    const last8 = cleanNumber.length >= 8 ? cleanNumber.slice(-8) : cleanNumber;

    // 1. Verifica se alguma sessão conectada é do próprio dono deste número
    for (const [, sess] of Object.entries(sessions)) {
        const creds = sess?.sock?.authState?.creds;
        const me = creds?.me;
        if (me?.name) {
            const mePhone = me.id ? me.id.split(':')[0].split('@')[0] : '';
            if (mePhone === cleanNumber || (mePhone.length >= 8 && cleanNumber.length >= 8 && mePhone.slice(-8) === last8)) {
                return me.name;
            }
        }
    }

    // 2. Procura nas outras sessões ativas (mensagens recebidas com pushName ou contatos)
    for (const [sessId, sess] of Object.entries(sessions)) {
        if (sessId === excludeSessionId) continue;
        const store = sess?.store;
        if (!store) continue;

        // Verifica mensagens recebidas deste número
        for (const targetKey of [jid, cleanNumber]) {
            const msgs = store.messages?.[targetKey];
            if (msgs && Array.isArray(msgs)) {
                for (let i = msgs.length - 1; i >= 0; i--) {
                    if (!msgs[i].key?.fromMe && msgs[i].pushName && !globalDirectory.isInvalidName(msgs[i].pushName)) {
                        return msgs[i].pushName;
                    }
                }
            }
        }

        // Verifica contatos das outras sessões
        for (const targetKey of [jid, cleanNumber]) {
            const c = store.contacts?.[targetKey];
            if (c?.notify && c.notify !== c.name && !globalDirectory.isInvalidName(c.notify)) {
                return c.notify;
            }
            if (c?.name && !globalDirectory.isInvalidName(c.name)) {
                return c.name;
            }
        }
    }

    return null;
}

/**
 * Resolves full participant identity (PN, LID, session contact, global directory & CRM).
 */
async function resolveParticipantIdentity(sessionId, p) {
    const participant = typeof p === 'string' ? { id: p } : (p || {});
    const sock = sessions[sessionId]?.sock || null;
    const store = getStore(sessionId);

    let lid = globalDirectory.normalizeLid(participant.id)
        || globalDirectory.normalizeLid(participant.lid)
        || null;

    let phoneJid = null;
    if (typeof participant.phoneNumber === 'string' && participant.phoneNumber.endsWith('@s.whatsapp.net')) {
        phoneJid = normalizeUserJid(participant.phoneNumber);
    } else if (typeof participant.id === 'string' && participant.id.endsWith('@s.whatsapp.net')) {
        phoneJid = normalizeUserJid(participant.id);
    } else if (participant.phoneNumber) {
        const cleanFromField = globalDirectory.normalizePhone(participant.phoneNumber);
        if (cleanFromField) phoneJid = `${cleanFromField}@s.whatsapp.net`;
    }

    if (lid && phoneJid) {
        globalDirectory.recordLidMapping(lid, phoneJid);
    } else if (lid && !phoneJid) {
        const mapped = globalDirectory.resolvePhoneFromLid(lid);
        if (mapped?.jid) {
            phoneJid = mapped.jid;
        } else if (sock?.signalRepository?.lidMapping?.getPNForLID) {
            try {
                const pn = await sock.signalRepository.lidMapping.getPNForLID(lid);
                const cleanPn = globalDirectory.normalizePhone(pn);
                if (cleanPn) {
                    phoneJid = `${cleanPn}@s.whatsapp.net`;
                    globalDirectory.recordLidMapping(lid, phoneJid);
                }
            } catch (_) {}
        }
    }

    const cleanPhone = globalDirectory.normalizePhone(phoneJid) || null;
    const dir = globalDirectory.resolveIdentity(phoneJid || lid);

    const contactsMap = store?.contacts || {};
    const phoneContact = (phoneJid && contactsMap[phoneJid]) || (cleanPhone && contactsMap[cleanPhone]) || null;
    const lidContact = (lid && contactsMap[lid]) || null;
    const sessionContact = (phoneContact || lidContact) ? {
        name: phoneContact?.name || lidContact?.name || null,
        notify: phoneContact?.notify || lidContact?.notify || null,
        verifiedName: phoneContact?.verifiedName || lidContact?.verifiedName || null
    } : null;

    return {
        id: phoneJid || participant.id,
        jid: phoneJid || participant.id,
        lid: lid || dir?.lid || null,
        phoneNumber: cleanPhone || dir?.phone || null,
        name: sessionContact?.name || dir?.name || sessionContact?.notify || null,
        pushName: sessionContact?.notify || dir?.pushName || sessionContact?.name || dir?.name || null,
        pushname: sessionContact?.notify || dir?.pushName || sessionContact?.name || dir?.name || null,
        verifiedName: sessionContact?.verifiedName || dir?.verifiedName || null,
        crmName: dir?.crmName || null,
        crmContext: dir?.crmContext || null,
        isBusiness: Boolean(dir?.isBusiness),
        isMyContact: Boolean(sessionContact?.name || dir?.addressbookName),
        admin: participant.admin || null,
        isAdmin: participant.admin === 'admin' || participant.admin === 'superadmin',
        isSuperAdmin: participant.admin === 'superadmin'
    };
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

/**
 * Requests on-demand message history from WhatsApp for a given chat/group JID.
 */
async function fetchChatHistory(sessionId, { jid, count = 50 } = {}) {
    const sock = getSocket(sessionId);
    const store = getStore(sessionId);
    const targetJid = normalizeChatTargetJid(jid);
    if (!targetJid) {
        throw new Error('Parâmetro "jid" inválido ou obrigatório.');
    }

    const msgCount = Math.max(1, Math.min(500, Number(count) || 50));
    const list = Array.isArray(store?.messages?.[targetJid]) ? store.messages[targetJid] : [];

    let oldestMsgKey = { remoteJid: targetJid, fromMe: false, id: 'init' };
    let oldestMsgTimestamp = Date.now();

    if (list.length > 0) {
        let oldest = list[0];
        let minTs = Infinity;
        for (const m of list) {
            let rawTs = m?.messageTimestamp;
            if (rawTs && typeof rawTs === 'object' && typeof rawTs.low === 'number') {
                rawTs = rawTs.low;
            }
            const numTs = Number(rawTs);
            if (Number.isFinite(numTs) && numTs > 0 && numTs < minTs) {
                minTs = numTs;
                oldest = m;
            }
        }
        if (oldest?.key?.id) {
            oldestMsgKey = {
                remoteJid: oldest.key.remoteJid || targetJid,
                fromMe: Boolean(oldest.key.fromMe),
                id: oldest.key.id
            };
        }
        if (Number.isFinite(minTs) && minTs > 0) {
            oldestMsgTimestamp = minTs < 1e12 ? minTs * 1000 : minTs;
        }
    }

    await sock.fetchMessageHistory(msgCount, oldestMsgKey, oldestMsgTimestamp || Date.now());
    return {
        success: true,
        message: 'Solicitação de histórico enviada ao WhatsApp'
    };
}

/**
 * Saves or updates a contact in the WhatsApp device address book, local store, and global directory.
 */
async function saveContactToWhatsApp(sessionId, { phone, name } = {}) {
    const sock = getSocket(sessionId);
    const store = getStore(sessionId);
    const cleanNumber = String(phone || '').replace(/@.*/g, '').replace(/\D/g, '');
    const cleanName = typeof name === 'string' ? name.trim() : '';

    if (!cleanNumber || !cleanName) {
        throw new Error('Parâmetros "phone" e "name" são obrigatórios.');
    }

    const jid = `${cleanNumber}@s.whatsapp.net`;
    if (typeof sock.addOrEditContact === 'function') {
        await sock.addOrEditContact(jid, { fullName: cleanName });
    }

    if (store) {
        mergeContact(store, { id: jid, name: cleanName, phoneNumber: jid });
        if (store.scheduleStoreSave) {
            store.scheduleStoreSave();
        }
    } else {
        globalDirectory.upsertIdentity({ phone: cleanNumber, addressbookName: cleanName });
    }

    return { success: true, jid, name: cleanName };
}

// ==========================================
// STATUS / STORIES (status@broadcast, Recado e Privacidade)
// ==========================================

function normalizeStatusTargetJid(value) {
    if (!value || typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (trimmed.includes('@s.whatsapp.net') || trimmed.includes('@lid')) {
        return normalizeUserJid(trimmed);
    }
    const clean = trimmed.replace(/@.*/g, '').replace(/\D/g, '');
    if (!clean) return null;
    return `${clean}@s.whatsapp.net`;
}

function resolveStatusJidList(sessionId, { statusJidList, allContacts = false } = {}) {
    const sock = getSocket(sessionId);
    const store = getStore(sessionId);
    const jids = new Set();

    const meJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;
    if (meJid) jids.add(meJid);

    const hasExplicitList = Array.isArray(statusJidList) && statusJidList.length > 0;
    if (hasExplicitList) {
        for (const item of statusJidList) {
            const normalized = normalizeStatusTargetJid(String(item || ''));
            if (normalized) jids.add(normalized);
        }
    }

    if (allContacts || !hasExplicitList) {
        if (store?.contacts) {
            for (const c of Object.values(store.contacts)) {
                const candidate = c?.id;
                if (candidate && candidate.endsWith('@s.whatsapp.net') && !isIgnoredJid(candidate)) {
                    jids.add(normalizeUserJid(candidate));
                }
            }
        }
        if (store?.chats) {
            for (const ch of Object.values(store.chats)) {
                const candidate = ch?.id;
                if (candidate && candidate.endsWith('@s.whatsapp.net') && !isIgnoredJid(candidate)) {
                    jids.add(normalizeUserJid(candidate));
                }
            }
        }
    }

    return Array.from(jids).filter(Boolean);
}

async function sendTextStatus(sessionId, { text, backgroundColor, font, statusJidList, allContacts } = {}) {
    if (!text || String(text).trim() === '') {
        throw new Error('O parâmetro "text" é obrigatório.');
    }

    const sock = getSocket(sessionId);
    const store = getStore(sessionId);
    const recipients = resolveStatusJidList(sessionId, { statusJidList, allContacts });

    const result = await sock.sendMessage(
        'status@broadcast',
        { text: String(text) },
        {
            backgroundColor: backgroundColor || '#315575',
            font: font !== undefined && font !== null ? Number(font) : 0,
            statusJidList: recipients,
            broadcast: true
        }
    );

    if (store && result) {
        recordStatusMessage(store, result);
    }

    return {
        success: true,
        messageId: result?.key?.id || null,
        recipientsCount: recipients.length,
        result
    };
}

async function sendMediaStatus(sessionId, { type, buffer, mimetype, caption, backgroundColor, statusJidList, allContacts } = {}) {
    const cleanType = String(type || '').toLowerCase();
    if (!['image', 'video', 'audio'].includes(cleanType)) {
        throw new Error('Tipo de mídia inválido para status. Use "image", "video" ou "audio".');
    }
    if (!buffer || !Buffer.isBuffer(buffer)) {
        throw new Error('Conteúdo de mídia (buffer) é obrigatório.');
    }

    const sock = getSocket(sessionId);
    const store = getStore(sessionId);
    const recipients = resolveStatusJidList(sessionId, { statusJidList, allContacts });

    const payload = {};
    if (cleanType === 'image') {
        payload.image = buffer;
        if (caption) payload.caption = String(caption);
        if (mimetype) payload.mimetype = mimetype;
    } else if (cleanType === 'video') {
        payload.video = buffer;
        if (caption) payload.caption = String(caption);
        if (mimetype) payload.mimetype = mimetype;
    } else {
        payload.audio = buffer;
        payload.ptt = true;
        payload.mimetype = mimetype || 'audio/ogg; codecs=opus';
    }

    const options = {
        statusJidList: recipients,
        broadcast: true
    };
    if (backgroundColor) {
        options.backgroundColor = backgroundColor;
    }

    const result = await sock.sendMessage('status@broadcast', payload, options);
    if (store && result) {
        recordStatusMessage(store, result);
    }

    return {
        success: true,
        messageId: result?.key?.id || null,
        recipientsCount: recipients.length,
        result
    };
}

async function deleteStatus(sessionId, { messageId, statusJidList, allContacts } = {}) {
    if (!messageId) {
        throw new Error('O parâmetro "messageId" é obrigatório.');
    }
    const sock = getSocket(sessionId);
    const store = getStore(sessionId);
    const recipients = resolveStatusJidList(sessionId, { statusJidList, allContacts });
    const meJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : undefined;

    const result = await sock.sendMessage(
        'status@broadcast',
        {
            delete: {
                remoteJid: 'status@broadcast',
                fromMe: true,
                id: String(messageId),
                participant: meJid
            }
        },
        { statusJidList: recipients }
    );

    if (store && Array.isArray(store.statuses)) {
        store.statuses = store.statuses.filter((s) => s.id !== String(messageId));
    }

    return {
        success: true,
        deletedMessageId: String(messageId),
        result
    };
}

function listStatuses(sessionId, { participant, fromMe, limit = 50 } = {}) {
    const store = getStore(sessionId);
    if (!store) {
        throw new Error(`Sessão ${sessionId} não encontrada`);
    }

    pruneStatuses(store);
    let items = Array.isArray(store.statuses) ? [...store.statuses] : [];

    if (participant) {
        const cleanFilter = String(participant).replace(/@.*/g, '').replace(/\D/g, '');
        items = items.filter((item) => {
            if (!item.participant) return false;
            if (item.participant === participant) return true;
            const itemClean = item.participant.replace(/@.*/g, '').replace(/\D/g, '');
            return Boolean(cleanFilter && itemClean && itemClean === cleanFilter);
        });
    }

    if (fromMe !== undefined && fromMe !== null && fromMe !== '') {
        const wantFromMe = fromMe === true || fromMe === 'true' || fromMe === '1' || fromMe === 1;
        items = items.filter((item) => Boolean(item.fromMe) === wantFromMe);
    }

    items.sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0));

    const maxItems = Math.max(1, Math.min(300, Number(limit) || 50));
    const sliced = items.slice(0, maxItems).map((item) => {
        const { raw, ...rest } = item;
        return {
            ...rest,
            viewers: Array.isArray(store.statusReceipts?.[item.id]) ? store.statusReceipts[item.id] : []
        };
    });

    return {
        success: true,
        count: sliced.length,
        statuses: sliced
    };
}

async function readStatus(sessionId, { messageId, participant, keys } = {}) {
    const sock = getSocket(sessionId);
    let formattedKeys = [];

    if (Array.isArray(keys) && keys.length > 0) {
        formattedKeys = keys
            .filter((k) => k && k.id && k.participant)
            .map((k) => ({
                remoteJid: 'status@broadcast',
                id: String(k.id),
                participant: normalizeStatusTargetJid(String(k.participant))
            }))
            .filter((k) => k.participant);
    } else if (messageId && participant) {
        const participantJid = normalizeStatusTargetJid(String(participant));
        if (!participantJid) {
            throw new Error('Parâmetro "participant" inválido.');
        }
        formattedKeys = [{
            remoteJid: 'status@broadcast',
            id: String(messageId),
            participant: participantJid
        }];
    }

    if (formattedKeys.length === 0) {
        throw new Error('Informe "messageId" e "participant" (ou array "keys").');
    }

    await sock.readMessages(formattedKeys);
    return {
        success: true,
        readCount: formattedKeys.length,
        keys: formattedKeys
    };
}

async function reactStatus(sessionId, { messageId, participant, emoji } = {}) {
    if (!messageId || !participant || !emoji) {
        throw new Error('Parâmetros "messageId", "participant" e "emoji" são obrigatórios.');
    }

    const sock = getSocket(sessionId);
    const participantJid = normalizeStatusTargetJid(String(participant));
    if (!participantJid) {
        throw new Error('Parâmetro "participant" inválido.');
    }
    const meJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;
    const statusJidList = Array.from(new Set([participantJid, meJid].filter(Boolean)));

    const result = await sock.sendMessage(
        'status@broadcast',
        {
            react: {
                text: String(emoji),
                key: {
                    remoteJid: 'status@broadcast',
                    id: String(messageId),
                    participant: participantJid,
                    fromMe: false
                }
            }
        },
        { statusJidList }
    );

    return {
        success: true,
        result
    };
}

async function updateProfileStatus(sessionId, status) {
    if (status === undefined || status === null) {
        throw new Error('O parâmetro "status" é obrigatório.');
    }
    const sock = getSocket(sessionId);
    const text = String(status);
    await sock.updateProfileStatus(text);
    return {
        success: true,
        status: text
    };
}

async function fetchProfileStatus(sessionId, phoneOrNumbers) {
    const sock = getSocket(sessionId);
    const meJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;

    const list = Array.isArray(phoneOrNumbers)
        ? phoneOrNumbers
        : (phoneOrNumbers ? [phoneOrNumbers] : (meJid ? [meJid] : []));

    const jids = list
        .map((item) => normalizeStatusTargetJid(String(item || '')))
        .filter(Boolean);

    if (jids.length === 0) {
        throw new Error('Informe um número válido ou conecte a sessão.');
    }

    const raw = await sock.fetchStatus(...jids);
    const items = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    const first = items[0] || {};
    const statusVal = typeof first?.status === 'object'
        ? (first.status?.status ?? null)
        : (first?.status ?? null);
    const setAtVal = typeof first?.status === 'object'
        ? (first.status?.setAt ?? first?.setAt ?? null)
        : (first?.setAt ?? null);

    return {
        success: true,
        jid: first?.id || jids[0],
        status: statusVal,
        setAt: setAtVal,
        items,
        raw
    };
}

async function getStatusPrivacy(sessionId) {
    const sock = getSocket(sessionId);
    const settings = await sock.fetchPrivacySettings(true);
    return {
        success: true,
        statusPrivacy: settings?.status || null,
        privacySettings: settings
    };
}

async function updateStatusPrivacy(sessionId, value) {
    const valid = ['all', 'contacts', 'contact_blacklist', 'none'];
    const cleanValue = String(value || '').trim();
    if (!valid.includes(cleanValue)) {
        throw new Error(`Valor inválido para privacidade de status. Use um de: ${valid.join(', ')}`);
    }
    const sock = getSocket(sessionId);
    await sock.updateStatusPrivacy(cleanValue);
    return {
        success: true,
        statusPrivacy: cleanValue
    };
}

module.exports = {
    connectToWhatsApp,
    getSocket,
    getStatus,
    getQrCode,
    getStore,
    findMessageById,
    logout,
    resetSession,
    downloadMedia,
    findChatMessagesByPhone,
    getMessageMetadata,
    getAllSessions,
    getSavedSessionIds,
    getWebhooks,
    getWebhook,
    getWebhookSecret,
    setWebhook,
    deleteWebhook,
    getOnlineStatus,
    setOnlineStatus,
    getButtonSettings,
    setButtonSettings,
    waitForDeliveryAck,
    resyncSessionContacts,
    updateContact,
    findGlobalPushName,
    resolveParticipantIdentity,
    fetchChatHistory,
    saveContactToWhatsApp,
    resolveStatusJidList,
    sendTextStatus,
    sendMediaStatus,
    deleteStatus,
    listStatuses,
    readStatus,
    reactStatus,
    updateProfileStatus,
    fetchProfileStatus,
    getStatusPrivacy,
    updateStatusPrivacy,
    globalDirectory
};
