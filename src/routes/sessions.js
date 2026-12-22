const express = require('express');
const router = express.Router();
const whatsapp = require('../whatsapp');
const { createRequireConnection, createValidateSessionParam } = require('../http/middlewares');
const { assertSafeWebhookUrl } = require('../utils/ssrf');
const { sessionLimiter } = require('../http/rateLimit');
const { logger } = require('../utils/logger');

const validateSessionParam = createValidateSessionParam({ paramName: 'sessionId', entityLabel: 'Sessão' });
const requireConnection = createRequireConnection(
    { paramName: 'sessionId', entityLabel: 'Sessão' },
    { getSocket: whatsapp.getSocket, getStatus: whatsapp.getStatus }
);

// ==========================================
// 1. GERENCIAMENTO DE SESSÕES
// ==========================================

// Lista todas as sessões ativas no servidor
router.get('/sessions', (req, res) => {
    res.json({ success: true, sessions: whatsapp.getAllSessions() });
});

// Inicia (ou reinicia) uma sessão
router.post('/:sessionId/start', sessionLimiter, validateSessionParam, async (req, res) => {
    try {
        await whatsapp.connectToWhatsApp(req.params.sessionId);
        res.json({ success: true, message: `Sessão ${req.params.sessionId} iniciada.` });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Status da Sessão
router.get('/:sessionId/status', validateSessionParam, (req, res) => {
    const status = whatsapp.getStatus(req.params.sessionId);
    res.json({ success: true, status });
});

// Retorna o QR Code em Base64
router.get('/:sessionId/qr', validateSessionParam, (req, res) => {
    const qrCode = whatsapp.getQrCode(req.params.sessionId);
    if (qrCode) {
        res.json({ success: true, qrCodeBase64: qrCode });
    } else {
        res.status(404).json({ error: 'QR Code ainda não está disponível ou já foi escaneado.' });
    }
});

// Logout da Sessão
router.post('/:sessionId/logout', sessionLimiter, validateSessionParam, requireConnection, async (req, res) => {
    try {
        await whatsapp.logout(req.params.sessionId);
        res.json({ success: true, message: 'Dispositivo desconectado com sucesso.' });
    } catch (error) {
        res.status(500).json({ error: 'Falha ao fazer logout.' });
    }
});

// Apaga totalmente a sessão (Delete file) — remoção definitiva.
router.delete('/:sessionId/session', sessionLimiter, validateSessionParam, async (req, res) => {
    try {
        await whatsapp.deleteSession(req.params.sessionId);
        res.json({ success: true, message: 'Sessão apagada completamente. Reinicie para escanear.' });
    } catch (error) {
        res.status(500).json({ error: 'Falha ao resetar sessão.' });
    }
});

// ==========================================
// 2. GERENCIAMENTO DE WEBHOOKS
// ==========================================

router.get('/:sessionId/webhook', validateSessionParam, (req, res) => {
    const url = whatsapp.getWebhook(req.params.sessionId);
    const secretInfo = whatsapp.getWebhookSecret(req.params.sessionId);
    res.json({
        success: true,
        webhookUrl: url,
        hasSecret: !!(secretInfo && secretInfo.secret),
        signMode: secretInfo ? secretInfo.mode : null
    });
});

router.post('/:sessionId/webhook', validateSessionParam, async (req, res) => {
    const { url, secret, signMode } = req.body;
    if (!url) return res.status(400).json({ error: 'A URL do webhook é obrigatória' });
    try {
        await assertSafeWebhookUrl(url); // anti-SSRF (metadata sempre; privados só via allowlist)
    } catch (error) {
        return res.status(400).json({ error: error.message || 'URL de webhook não permitida.' });
    }
    whatsapp.setWebhook(req.params.sessionId, url, secret, { signMode });
    res.json({ success: true, message: 'Webhook configurado com sucesso' });
});

router.delete('/:sessionId/webhook', validateSessionParam, (req, res) => {
    whatsapp.deleteWebhook(req.params.sessionId);
    res.json({ success: true, message: 'Webhook removido com sucesso' });
});

router.get('/:sessionId/online-status', validateSessionParam, (req, res) => {
    try {
        res.json({ success: true, showOnline: whatsapp.getOnlineStatus(req.params.sessionId) });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

router.put('/:sessionId/online-status', validateSessionParam, async (req, res) => {
    const { showOnline } = req.body;
    if (typeof showOnline !== 'boolean') {
        return res.status(400).json({ error: '"showOnline" deve ser true ou false.' });
    }

    try {
        await whatsapp.setOnlineStatus(req.params.sessionId, showOnline);
        res.json({ success: true, showOnline, message: 'Status online atualizado com sucesso.' });
    } catch (error) {
        logger.error('session.online_status_failed', { sessionId: req.params.sessionId, error: error.message });
        res.status(500).json({ error: error.message });
    }
});

// ==========================================
// CONFIGURAÇÕES DE PROTEÇÃO DE BOTÕES (PIX / 2FA)
// ==========================================

const buttonSettingsRouter = express.Router();

buttonSettingsRouter.get('/:sessionId/button-settings', validateSessionParam, (req, res) => {
    try {
        res.json({ success: true, ...whatsapp.getButtonSettings(req.params.sessionId) });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

buttonSettingsRouter.put('/:sessionId/button-settings', validateSessionParam, (req, res) => {
    try {
        const { mode, fallbackTimeoutMs } = req.body;
        const updated = whatsapp.setButtonSettings(req.params.sessionId, { mode, fallbackTimeoutMs });
        res.json({ success: true, ...updated, message: 'Configuração de proteção de botões salva com sucesso.' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

module.exports = { router, buttonSettingsRouter };
