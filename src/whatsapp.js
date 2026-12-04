const {
    default: makeWASocket,
    DisconnectReason,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    jidNormalizedUser
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const QRCode = require('qrcode');
const { useSQLiteAuthState, deleteSQLiteSession, listSavedSessionIds } = require('./sqliteAuthState');
const globalDirectory = require('./globalDirectory');

const {
    BASE_DIR,
    WA_VERSION_CACHE_TTL_MS,
    RECONNECT_BASE_DELAY_MS,
    RECONNECT_MAX_DELAY_MS,
    RECONNECT_STABLE_MS,
    RECONNECT_MAX_ATTEMPTS,
    sessions,
    isIgnoredJid,
    shouldIgnoreSocketJid,
    getCachedGroup,
    normalizeUserJid
} = require('./whatsapp/state');
const { waitForDeliveryAck } = require('./whatsapp/deliveryAck');
const {
    getWebhooks,
    getWebhook,
    setWebhook,
    deleteWebhook,
    getOnlineStatus,
    setOnlineStatus,
    getButtonSettings,
    setButtonSettings,
    getWebhookSecret
} = require('./whatsapp/persistence');
const { sendWebhook } = require('./whatsapp/webhooks');
const { mergeContact, resyncSessionContacts, updateContact, findGlobalPushName, resolveParticipantIdentity, saveContactToWhatsApp } = require('./whatsapp/contacts');
const { createStore } = require('./whatsapp/store');
const { recordStatusMessage, pruneStatuses } = require('./whatsapp/statuses');
const { findChatMessagesByPhone, getMessageMetadata, downloadMedia, fetchChatHistory } = require('./whatsapp/messages');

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
