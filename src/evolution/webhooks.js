const express = require('express');
const router = express.Router();
const { whatsapp, validateInstanceParam } = require('./shared');
const { assertSafeWebhookUrl } = require('../utils/ssrf');

// ==========================================
// 2. WEBHOOK CONFIG (Evolution Compat)
// ==========================================

// GET /webhook/find/:instance
router.get('/webhook/find/:instance', (req, res) => {
    const { instance } = req.params;
    const url = whatsapp.getWebhook(instance);
    const ownUrl = whatsapp.getWebhooks ? whatsapp.getWebhooks()[instance] : null;
    res.json({
        enabled: !!url,
        url: url || '',
        fallback: !!url && !ownUrl,
        webhook_by_events: false,
        webhook_base64: false,
        events: [
            'CONNECTION_UPDATE',
            'MESSAGES_UPSERT',
            'MESSAGES_UPDATE',
            'SEND_MESSAGE',
            'NEW_TOKEN'
        ],
        headers: {}
    });
});

// POST /webhook/set/:instance
router.post('/webhook/set/:instance', validateInstanceParam, async (req, res) => {
    const { instance } = req.params;
    const body = req.body || {};
    const webhookData = body.webhook || body;
    const url = webhookData.url;
    const enabled = webhookData.enabled !== undefined ? Boolean(webhookData.enabled) : Boolean(url);
    const secret = webhookData.secret;
    const secretEnabled = webhookData.secretEnabled !== undefined
        ? Boolean(webhookData.secretEnabled)
        : (webhookData.secret_enabled !== undefined ? Boolean(webhookData.secret_enabled) : Boolean(secret));

    if (enabled && url) {
        try {
            await assertSafeWebhookUrl(url); // anti-SSRF (metadata sempre; privados só via allowlist)
        } catch (error) {
            return res.status(400).json({ status: 'ERROR', message: error.message || 'URL de webhook não permitida.' });
        }
    }

    if (!enabled || !url) {
        whatsapp.deleteWebhook(instance);
    } else {
        whatsapp.setWebhook(instance, url, (secretEnabled && secret) ? secret : null);
    }

    res.json({
        status: 'SUCCESS',
        webhook: {
            enabled: Boolean(enabled && url),
            url: (enabled && url) ? url : '',
            webhook_by_events: Boolean(webhookData.webhook_by_events ?? webhookData.webhookByEvents ?? false),
            webhook_base64: Boolean(webhookData.base64 ?? webhookData.webhookBase64 ?? false),
            events: Array.isArray(webhookData.events) ? webhookData.events : [
                'CONNECTION_UPDATE',
                'MESSAGES_UPSERT',
                'MESSAGES_UPDATE',
                'SEND_MESSAGE',
                'NEW_TOKEN'
            ],
            headers: (webhookData.headers && typeof webhookData.headers === 'object') ? webhookData.headers : {}
        }
    });
});

module.exports = router;
