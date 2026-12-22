const fs = require('fs');
const crypto = require('crypto');
const { BASE_DIR, WEBHOOKS_FILE, SESSION_SETTINGS_FILE, sessions } = require('./state');
const { isValidSessionId, resolveInsideBase } = require('../utils/sessionId');
const {
    writeFileAtomic,
    mutateJsonFile,
    removeFileSerialized,
    serializeJson
} = require('../utils/atomicWrite');
const { createSessionApiKeyStore } = require('./sessionApiKeys');

// P1-3: toda escrita dos JSONs de estado (webhooks.json, session_settings.json e
// labels_<id>.json) passa por escrita atômica (temp + fsync + rename) e é
// serializada por arquivo (fila em memória em `utils/atomicWrite`). As mutações
// lógicas usam `mutateJsonFile` (leitura-modificação-escrita DENTRO da fila), de
// modo que chamadas concorrentes não perdem atualização. O formato gravado é
// idêntico ao histórico (`JSON.stringify(data, null, 2)`).

function readJsonFile(file) {
    if (!fs.existsSync(file)) return {};
    try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (e) {
        return {};
    }
}

/** Mutação serializada de um JSON de estado (retorna Promise do novo doc). */
function mutateJson(file, mutator) {
    return mutateJsonFile(file, mutator, { read: readJsonFile, serialize: serializeJson });
}

function getWebhooks() {
    return readJsonFile(WEBHOOKS_FILE);
}

/**
 * P1-3: grava webhooks.json de forma atômica e serializada.
 * Retorna uma Promise (a ordem entre chamadas concorrentes é garantida);
 * `await` é opcional para os chamadores síncronos históricos.
 */
function saveWebhooks(data) {
    return writeFileAtomic(WEBHOOKS_FILE, serializeJson(data));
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
    const entry = secret
        ? { url, secret, signMode: options.signMode || 'simple', secretHeader: options.secretHeader }
        : url;
    // RMW serializado: retorno continua síncrono (void), gravação em segundo plano.
    return mutateJson(WEBHOOKS_FILE, (data) => {
        const next = { ...data };
        next[sessionId] = entry;
        return next;
    });
}

function deleteWebhook(sessionId) {
    return mutateJson(WEBHOOKS_FILE, (data) => {
        const next = { ...data };
        delete next[sessionId];
        return next;
    });
}

function getSessionSettings() {
    const settings = readJsonFile(SESSION_SETTINGS_FILE);
    if (Array.isArray(settings)) return {};
    return settings;
}

function setSessionSetting(sessionId, patch) {
    return mutateJson(SESSION_SETTINGS_FILE, (current) => {
        const settings = current && !Array.isArray(current) ? current : {};
        return {
            ...settings,
            [sessionId]: { ...settings[sessionId], ...patch }
        };
    });
}

// P3-3C: apiKey opcional por sessão (session_settings.json). Helpers extraídos
// para `whatsapp/sessionApiKeys` (mantém este arquivo abaixo de 350 linhas).
const { getSessionApiKey, setSessionApiKey } = createSessionApiKeyStore({
    getSessionSettings,
    mutateJson,
    settingsFile: SESSION_SETTINGS_FILE
});

function getOnlineStatus(sessionId) {
    return getSessionSettings()[sessionId]?.showOnline === true;
}

async function setOnlineStatus(sessionId, showOnline) {
    await setSessionSetting(sessionId, { showOnline });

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

    // RMW serializado em segundo plano (retorno síncrono histórico preservado).
    setSessionSetting(sessionId, { buttonMode: cleanMode, fallbackTimeoutMs: cleanTimeout }).catch(() => {});
    return {
        mode: cleanMode,
        fallbackTimeoutMs: cleanTimeout
    };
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

// Função para carregar labels persistidos do disco
function getPersistedLabels(sessionId) {
    if (!isValidSessionId(sessionId)) return {};
    const file = resolveInsideBase(BASE_DIR, `labels_${sessionId}.json`);
    return readJsonFile(file);
}

/** P1-3: escrita atômica serializada de labels_<id>.json (retorna Promise). */
function savePersistedLabels(sessionId, labels) {
    if (!isValidSessionId(sessionId)) {
        throw new Error('sessionId inválido: labels não foram gravados.');
    }
    const file = resolveInsideBase(BASE_DIR, `labels_${sessionId}.json`);
    return writeFileAtomic(file, serializeJson(labels));
}

// ==========================================
// P2-2: persistência de labelAssocs (associações jid -> labelIds)
// ==========================================

/**
 * Lê as associações persistidas de uma sessão. Arquivo SEPARADO
 * (`label_assocs_<id>.json`) para não alterar o formato histórico de
 * `labels_<id>.json` consumido por outras ferramentas.
 * @returns {Record<string, string[]>}
 */
function getPersistedLabelAssocs(sessionId) {
    if (!isValidSessionId(sessionId)) return {};
    const file = resolveInsideBase(BASE_DIR, `label_assocs_${sessionId}.json`);
    const parsed = readJsonFile(file);
    const result = {};
    for (const [jid, labelIds] of Object.entries(parsed || {})) {
        if (Array.isArray(labelIds)) {
            result[jid] = labelIds.filter((id) => typeof id === 'string' && id);
        }
    }
    return result;
}

/**
 * Grava as associações atomicamente e serializadas (retorna Promise). Escritas
 * concorrentes são enfileiradas por arquivo em `utils/atomicWrite`.
 */
function savePersistedLabelAssocs(sessionId, labelAssocs) {
    if (!isValidSessionId(sessionId)) {
        throw new Error('sessionId inválido: labelAssocs não foram gravados.');
    }
    const file = resolveInsideBase(BASE_DIR, `label_assocs_${sessionId}.json`);
    const clean = {};
    for (const [jid, labelIds] of Object.entries(labelAssocs || {})) {
        if (Array.isArray(labelIds) && labelIds.length > 0) {
            clean[jid] = labelIds.filter((id) => typeof id === 'string' && id);
        }
    }
    return writeFileAtomic(file, serializeJson(clean));
}

/**
 * Aplica UMA associação de etiqueta ao estado em memória (`labelAssocs`).
 * Muta o objeto recebido e devolve `true` se houve mudança. Puro (sem I/O) —
 * o chamador decide quando persistir. Mantido aqui para ser reutilizável e
 * testável sem depender do `store`.
 * @param {Record<string, string[]>} labelAssocs
 * @param {{ type: string, association?: { chatId?: string, messageId?: string, labelId?: string }|null }} event
 */
function applyLabelAssociation(labelAssocs, { type, association } = {}) {
    if (!labelAssocs || !association) return false;
    const jid = association.chatId || association.messageId;
    const labelId = association.labelId;
    if (!jid || !labelId) return false;

    if (type === 'add') {
        const list = labelAssocs[jid] || (labelAssocs[jid] = []);
        if (list.includes(labelId)) return false;
        list.push(labelId);
        return true;
    }
    if (type === 'remove') {
        if (!Array.isArray(labelAssocs[jid])) return false;
        const next = labelAssocs[jid].filter((id) => id !== labelId);
        if (next.length === labelAssocs[jid].length) return false;
        if (next.length === 0) delete labelAssocs[jid];
        else labelAssocs[jid] = next;
        return true;
    }
    return false;
}

/**
 * Remove dados persistidos de uma sessão (P1-1, exclusão definitiva):
 * webhooks.json, session_settings.json e labels_<sessionId>.json.
 * Só grava os JSONs quando a entrada realmente existia (evita tocar no disco à toa).
 * Identificadores inválidos não tocam no filesystem.
 * @returns {{ webhook: boolean, settings: boolean, labels: boolean }}
 */
async function resetSessionData(sessionId) {
    const result = { webhook: false, settings: false, labels: false };
    if (!isValidSessionId(sessionId)) return result;

    const pending = [];

    const webhooks = getWebhooks();
    if (Object.prototype.hasOwnProperty.call(webhooks, sessionId)) {
        pending.push(mutateJson(WEBHOOKS_FILE, (data) => {
            const next = { ...data };
            delete next[sessionId];
            return next;
        }).catch(() => {}));
        result.webhook = true;
    }

    const settings = getSessionSettings();
    if (Object.prototype.hasOwnProperty.call(settings, sessionId)) {
        pending.push(mutateJson(SESSION_SETTINGS_FILE, (data) => {
            const next = { ...data };
            delete next[sessionId];
            return next;
        }).catch(() => {}));
        result.settings = true;
    }

    const labelsFile = resolveInsideBase(BASE_DIR, `labels_${sessionId}.json`);
    if (fs.existsSync(labelsFile)) {
        // Remoção serializada na mesma fila das escritas de labels (aguardada).
        pending.push(removeFileSerialized(labelsFile).catch(() => {
            try { fs.rmSync(labelsFile, { force: true }); } catch (_) {}
        }));
        result.labels = true;
    }

    // P2-2: remove também as associações persistidas (label_assocs_<id>.json).
    const assocsFile = resolveInsideBase(BASE_DIR, `label_assocs_${sessionId}.json`);
    if (fs.existsSync(assocsFile)) {
        pending.push(removeFileSerialized(assocsFile).catch(() => {
            try { fs.rmSync(assocsFile, { force: true }); } catch (_) {}
        }));
    }

    await Promise.all(pending);
    return result;
}

module.exports = {
    getWebhooks,
    saveWebhooks,
    getWebhook,
    setWebhook,
    deleteWebhook,
    getSessionSettings,
    getSessionApiKey,
    setSessionApiKey,
    getOnlineStatus,
    setOnlineStatus,
    getButtonSettings,
    setButtonSettings,
    getWebhookSecret,
    buildWebhookHeaders,
    getPersistedLabels,
    savePersistedLabels,
    getPersistedLabelAssocs,
    savePersistedLabelAssocs,
    applyLabelAssociation,
    resetSessionData
};
