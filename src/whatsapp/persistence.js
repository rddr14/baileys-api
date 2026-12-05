const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { BASE_DIR, WEBHOOKS_FILE, SESSION_SETTINGS_FILE, sessions } = require('./state');
const { isValidSessionId, resolveInsideBase } = require('../utils/sessionId');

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

// Função para carregar labels persistidos do disco
function getPersistedLabels(sessionId) {
    if (!isValidSessionId(sessionId)) return {};
    const file = resolveInsideBase(BASE_DIR, `labels_${sessionId}.json`);
    if (!fs.existsSync(file)) return {};
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return {}; }
}

function savePersistedLabels(sessionId, labels) {
    if (!isValidSessionId(sessionId)) {
        throw new Error('sessionId inválido: labels não foram gravados.');
    }
    const file = resolveInsideBase(BASE_DIR, `labels_${sessionId}.json`);
    fs.writeFileSync(file, JSON.stringify(labels, null, 2));
}

/**
 * Remove dados persistidos de uma sessão (P1-1, exclusão definitiva):
 * webhooks.json, session_settings.json e labels_<sessionId>.json.
 * Só grava os JSONs quando a entrada realmente existia (evita tocar no disco à toa).
 * Identificadores inválidos não tocam no filesystem.
 * @returns {{ webhook: boolean, settings: boolean, labels: boolean }}
 */
function resetSessionData(sessionId) {
    const result = { webhook: false, settings: false, labels: false };
    if (!isValidSessionId(sessionId)) return result;

    const webhooks = getWebhooks();
    if (Object.prototype.hasOwnProperty.call(webhooks, sessionId)) {
        delete webhooks[sessionId];
        saveWebhooks(webhooks);
        result.webhook = true;
    }

    const settings = getSessionSettings();
    if (Object.prototype.hasOwnProperty.call(settings, sessionId)) {
        delete settings[sessionId];
        fs.writeFileSync(SESSION_SETTINGS_FILE, JSON.stringify(settings, null, 2));
        result.settings = true;
    }

    const labelsFile = resolveInsideBase(BASE_DIR, `labels_${sessionId}.json`);
    if (fs.existsSync(labelsFile)) {
        fs.rmSync(labelsFile, { force: true });
        result.labels = true;
    }

    return result;
}

module.exports = {
    getWebhooks,
    saveWebhooks,
    getWebhook,
    setWebhook,
    deleteWebhook,
    getSessionSettings,
    getOnlineStatus,
    setOnlineStatus,
    getButtonSettings,
    setButtonSettings,
    getWebhookSecret,
    buildWebhookHeaders,
    getPersistedLabels,
    savePersistedLabels,
    resetSessionData
};
