const express = require('express');
const router = express.Router();
const { whatsapp, assertValidInstanceName } = require('./shared');
const { sessionLimiter } = require('../http/rateLimit');

// ==========================================
// 1. INSTÂNCIA & SESSÕES (Evolution Compat)
// ==========================================

// GET /instance/fetchInstances
router.get('/instance/fetchInstances', (req, res) => {
    try {
        const allSessions = whatsapp.getAllSessions();
        const instances = allSessions.map(s => {
            const state = s.status === 'connected' ? 'open' : (s.status === 'qr_ready' ? 'qrcode' : 'close');
            const ownerJid = s.phone ? `${s.phone}@s.whatsapp.net` : null;
            const btnSettings = whatsapp.getButtonSettings(s.sessionId);
            const alwaysOnline = whatsapp.getOnlineStatus(s.sessionId);
            return {
                name: s.sessionId,
                instanceName: s.sessionId,
                token: s.sessionId,
                connectionStatus: state,
                ownerJid,
                profileName: s.name,
                profilePicUrl: null,
                buttonMode: btnSettings.mode,
                alwaysOnline,
                instance: {
                    instanceName: s.sessionId,
                    owner: ownerJid,
                    profileName: s.name,
                    profilePictureUrl: null,
                    state: state,
                    status: state
                }
            };
        });
        res.json(instances);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// POST /instance/create
router.post('/instance/create', sessionLimiter, async (req, res) => {
    try {
        const { instanceName, webhook, alwaysOnline, showOnline } = req.body;
        if (!instanceName) {
            return res.status(400).json({ error: 'instanceName é obrigatório.' });
        }
        try {
            assertValidInstanceName(instanceName);
        } catch (validationError) {
            return res.status(400).json({ error: validationError.message });
        }
        const webhookUrl = typeof webhook === 'string' ? webhook : webhook?.url;
        if (webhookUrl) {
            whatsapp.setWebhook(instanceName, webhookUrl);
        }
        if (alwaysOnline !== undefined || showOnline !== undefined) {
            await whatsapp.setOnlineStatus(instanceName, Boolean(alwaysOnline ?? showOnline)).catch(() => { });
        }
        await whatsapp.connectToWhatsApp(instanceName);
        res.status(201).json({
            instance: {
                instanceName,
                status: 'created'
            },
            hash: {
                apikey: instanceName
            }
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// GET /instance/connect/:instance
router.get('/instance/connect/:instance', sessionLimiter, async (req, res) => {
    const { instance } = req.params;
    try {
        const status = whatsapp.getStatus(instance);
        if (status === 'not_found' || status === 'disconnected') {
            await whatsapp.connectToWhatsApp(instance);
        }
        const qrCodeBase64 = whatsapp.getQrCode(instance);
        const currentStatus = whatsapp.getStatus(instance);

        res.json({
            base64: qrCodeBase64,
            qrcode: qrCodeBase64,
            instance: {
                instanceName: instance,
                state: currentStatus === 'connected' ? 'open' : (qrCodeBase64 ? 'qrcode' : 'connecting')
            }
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// GET /instance/connectionState/:instance
router.get('/instance/connectionState/:instance', (req, res) => {
    const { instance } = req.params;
    const status = whatsapp.getStatus(instance);
    if (status === 'not_found') {
        return res.status(404).json({ error: 'Instance not found' });
    }
    const state = status === 'connected' ? 'open' : (status === 'qr_ready' ? 'qrcode' : 'close');
    res.json({
        instance: {
            instanceName: instance,
            state: state
        }
    });
});

// DELETE /instance/logout/:instance
router.delete('/instance/logout/:instance', sessionLimiter, async (req, res) => {
    const { instance } = req.params;
    try {
        await whatsapp.logout(instance);
        res.json({ status: 'SUCCESS', message: 'Desconectado com sucesso' });
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// DELETE /instance/delete/:instance
router.delete('/instance/delete/:instance', sessionLimiter, async (req, res) => {
    const { instance } = req.params;
    try {
        await whatsapp.deleteSession(instance);
        res.json({ status: 'SUCCESS', message: 'Instância removida com sucesso' });
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// PUT /instance/update/:instance
router.put('/instance/update/:instance', async (req, res) => {
    try {
        const { instance } = req.params;
        const { alwaysOnline, showOnline, mode, protectionMode, fallbackTimeoutMs } = req.body || {};

        if (alwaysOnline !== undefined || showOnline !== undefined) {
            await whatsapp.setOnlineStatus(instance, Boolean(alwaysOnline ?? showOnline));
        }

        if (mode !== undefined || protectionMode !== undefined || fallbackTimeoutMs !== undefined) {
            whatsapp.setButtonSettings(instance, {
                mode: mode || protectionMode,
                fallbackTimeoutMs
            });
        }

        res.json({
            status: 'SUCCESS',
            message: 'Configurações atualizadas',
            alwaysOnline: whatsapp.getOnlineStatus(instance),
            buttonSettings: whatsapp.getButtonSettings(instance)
        });
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

module.exports = router;
