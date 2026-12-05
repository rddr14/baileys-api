const express = require('express');
const router = express.Router();
const { whatsapp, requireConnection, validateInstanceParam } = require('./shared');
const { downloadSafeBuffer } = require('../utils/ssrf');
const { bulkLimiter } = require('../http/rateLimit');

// ==========================================
// STATUS / STORIES & PROFILE STATUS (Evolution Compat)
// ==========================================

// POST /message/sendStatus/:instance
router.post('/message/sendStatus/:instance', validateInstanceParam, requireConnection, bulkLimiter, async (req, res) => {
    try {
        const { instance } = req.params;
        const {
            type = 'text',
            content,
            text,
            caption,
            backgroundColor,
            font,
            allContacts = true,
            statusJidList
        } = req.body || {};

        const cleanType = String(type || 'text').toLowerCase();
        if (cleanType === 'text') {
            const finalText = content ?? text;
            if (!finalText) {
                return res.status(400).json({ status: 'ERROR', message: 'Parâmetro content é obrigatório para status de texto.' });
            }
            const out = await whatsapp.sendTextStatus(instance, {
                text: finalText,
                backgroundColor,
                font,
                statusJidList,
                allContacts: Boolean(allContacts)
            });
            return res.json(out.result || out);
        }

        const mediaSource = content;
        if (!mediaSource) {
            return res.status(400).json({ status: 'ERROR', message: 'Parâmetro content (URL ou base64) é obrigatório.' });
        }

        let buffer;
        let mimetype = null;
        if (String(mediaSource).startsWith('http://') || String(mediaSource).startsWith('https://')) {
            // Anti-SSRF: valida DNS/IP, timeout e tamanho máximo (modo estrito).
            const downloaded = await downloadSafeBuffer(String(mediaSource));
            buffer = downloaded.buffer;
            mimetype = downloaded.contentType || null;
        } else {
            const raw = String(mediaSource);
            let clean = raw;
            if (raw.includes(';base64,')) {
                const [header, data] = raw.split(';base64,');
                clean = data;
                if (header.startsWith('data:')) mimetype = header.slice(5) || null;
            }
            buffer = Buffer.from(clean, 'base64');
        }

        const out = await whatsapp.sendMediaStatus(instance, {
            type: cleanType,
            buffer,
            mimetype,
            caption,
            backgroundColor,
            statusJidList,
            allContacts: Boolean(allContacts)
        });
        res.json(out.result || out);
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST /chat/updateProfileStatus/:instance
router.post('/chat/updateProfileStatus/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { instance } = req.params;
        const { status } = req.body || {};
        if (status === undefined || status === null) {
            return res.status(400).json({ status: 'ERROR', message: 'Parâmetro status é obrigatório.' });
        }
        const out = await whatsapp.updateProfileStatus(instance, status);
        res.json({ status: 'SUCCESS', ...out });
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST /chat/fetchProfileStatus/:instance
router.post('/chat/fetchProfileStatus/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { instance } = req.params;
        const { number } = req.body || {};
        const out = await whatsapp.fetchProfileStatus(instance, number || null);
        res.json(out);
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

module.exports = router;
