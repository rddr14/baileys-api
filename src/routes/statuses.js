const express = require('express');
const router = express.Router();
const fs = require('fs');
const whatsapp = require('../whatsapp');
const { createRequireConnection, createValidateSessionParam } = require('../http/middlewares');
const { uploadSingle, cleanupRequestUploads } = require('../http/uploads');
const { downloadSafeBuffer } = require('../utils/ssrf');
const { toSafeString } = require('../http/validation');
const { logger } = require('../utils/logger');

const validateSessionParam = createValidateSessionParam({ paramName: 'sessionId', entityLabel: 'Sessão' });
const requireConnection = createRequireConnection(
    { paramName: 'sessionId', entityLabel: 'Sessão' },
    { getSocket: whatsapp.getSocket, getStatus: whatsapp.getStatus }
);

// ============================================================
// Status / Stories (status@broadcast), Recado e Privacidade
// ============================================================

function parseStatusJidListInput(raw) {
    if (!raw) return undefined;
    if (Array.isArray(raw)) return raw;
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) return undefined;
        if (trimmed.startsWith('[')) {
            try {
                const parsed = JSON.parse(trimmed);
                if (Array.isArray(parsed)) return parsed;
            } catch (_) {}
        }
        return trimmed.split(',').map((s) => s.trim()).filter(Boolean);
    }
    return undefined;
}

function parseBooleanInput(val) {
    return val === true || val === 'true' || val === '1' || val === 1;
}

async function resolveMediaBufferFromRequest(req) {
    const file = req.file;
    const { url, base64, mimetype: bodyMimetype } = req.body || {};

    if (file) {
        return {
            buffer: fs.readFileSync(file.path),
            mimetype: bodyMimetype || file.mimetype || null
        };
    }
    if (url && (String(url).startsWith('http://') || String(url).startsWith('https://'))) {
        // Anti-SSRF: valida DNS/IP, timeout e tamanho máximo (modo estrito).
        const { buffer, contentType } = await downloadSafeBuffer(String(url));
        return {
            buffer,
            mimetype: bodyMimetype || contentType || null
        };
    }
    if (base64) {
        const raw = String(base64);
        let inferredMime = null;
        let clean = raw;
        if (raw.includes(';base64,')) {
            const [header, data] = raw.split(';base64,');
            clean = data;
            if (header.startsWith('data:')) {
                inferredMime = header.slice(5) || null;
            }
        }
        return {
            buffer: Buffer.from(clean, 'base64'),
            mimetype: bodyMimetype || inferredMime || null
        };
    }
    return { buffer: null, mimetype: bodyMimetype || null };
}

router.post('/:sessionId/status/text', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { text, content, message, backgroundColor, font, statusJidList, allContacts } = req.body || {};
        const finalText = text ?? content ?? message;
        if (!finalText || String(finalText).trim() === '') {
            return res.status(400).json({ error: 'O parâmetro "text" é obrigatório.' });
        }

        const result = await whatsapp.sendTextStatus(req.params.sessionId, {
            text: finalText,
            backgroundColor,
            font,
            statusJidList: parseStatusJidListInput(statusJidList),
            allContacts: parseBooleanInput(allContacts)
        });
        res.json(result);
    } catch (error) {
        logger.error('status.text_publish_failed', { sessionId: req.params.sessionId, error: error.message });
        res.status(500).json({ error: error.message || 'Falha ao publicar status de texto.' });
    }
});

router.post('/:sessionId/status/media', validateSessionParam, requireConnection, uploadSingle('file'), async (req, res) => {
    try {
        const { type, caption, backgroundColor, statusJidList, allContacts } = req.body || {};
        const { buffer, mimetype } = await resolveMediaBufferFromRequest(req);

        if (!buffer) {
            return res.status(400).json({ error: 'Envie "file", "url" ou "base64" para publicar mídia no status.' });
        }

        let mediaType = type ? String(type).toLowerCase() : '';
        if (!mediaType && mimetype) {
            if (mimetype.startsWith('image/')) mediaType = 'image';
            else if (mimetype.startsWith('video/')) mediaType = 'video';
            else if (mimetype.startsWith('audio/')) mediaType = 'audio';
        }
        if (!['image', 'video', 'audio'].includes(mediaType)) {
            return res.status(400).json({ error: 'Tipo inválido. Informe "type" como "image", "video" ou "audio".' });
        }

        const result = await whatsapp.sendMediaStatus(req.params.sessionId, {
            type: mediaType,
            buffer,
            mimetype,
            caption,
            backgroundColor,
            statusJidList: parseStatusJidListInput(statusJidList),
            allContacts: parseBooleanInput(allContacts)
        });
        res.json(result);
    } catch (error) {
        logger.error('status.media_publish_failed', { sessionId: req.params.sessionId, error: error.message });
        res.status(500).json({ error: error.message || 'Falha ao publicar status de mídia.' });
    } finally {
        cleanupRequestUploads(req);
    }
});

router.post('/:sessionId/status/send', validateSessionParam, requireConnection, uploadSingle('file'), async (req, res) => {
    try {
        const { type = 'text', text, content, message, caption, backgroundColor, font, statusJidList, allContacts } = req.body || {};
        const cleanType = String(type || 'text').toLowerCase();
        const parsedJids = parseStatusJidListInput(statusJidList);
        const isAllContacts = parseBooleanInput(allContacts);

        if (cleanType === 'text') {
            await resolveMediaBufferFromRequest(req); // garante limpeza caso arquivo tenha sido enviado por engano
            const finalText = text ?? content ?? message;
            if (!finalText || String(finalText).trim() === '') {
                return res.status(400).json({ error: 'O parâmetro "text" ou "content" é obrigatório para status de texto.' });
            }
            const result = await whatsapp.sendTextStatus(req.params.sessionId, {
                text: finalText,
                backgroundColor,
                font,
                statusJidList: parsedJids,
                allContacts: isAllContacts
            });
            return res.json(result);
        }

        const { buffer, mimetype } = await resolveMediaBufferFromRequest(req);
        if (!buffer) {
            return res.status(400).json({ error: 'Envie "file", "url" ou "base64" para publicar mídia no status.' });
        }

        const result = await whatsapp.sendMediaStatus(req.params.sessionId, {
            type: cleanType,
            buffer,
            mimetype,
            caption: caption ?? text ?? content,
            backgroundColor,
            statusJidList: parsedJids,
            allContacts: isAllContacts
        });
        res.json(result);
    } catch (error) {
        logger.error('status.publish_failed', { sessionId: req.params.sessionId, error: error.message });
        res.status(500).json({ error: error.message || 'Falha ao publicar status.' });
    } finally {
        cleanupRequestUploads(req);
    }
});

router.post('/:sessionId/status/delete', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { messageId, statusJidList, allContacts } = req.body || {};
        if (!messageId) {
            return res.status(400).json({ error: 'O parâmetro "messageId" é obrigatório.' });
        }
        const result = await whatsapp.deleteStatus(req.params.sessionId, {
            messageId,
            statusJidList: parseStatusJidListInput(statusJidList),
            allContacts: parseBooleanInput(allContacts)
        });
        res.json(result);
    } catch (error) {
        logger.error('status.delete_failed', { sessionId: req.params.sessionId, error: error.message });
        res.status(500).json({ error: error.message || 'Falha ao apagar status.' });
    }
});

router.delete('/:sessionId/status/:messageId', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { statusJidList, allContacts } = req.body || {};
        const result = await whatsapp.deleteStatus(req.params.sessionId, {
            messageId: req.params.messageId,
            statusJidList: parseStatusJidListInput(statusJidList),
            allContacts: parseBooleanInput(allContacts)
        });
        res.json(result);
    } catch (error) {
        logger.error('status.delete_failed', { sessionId: req.params.sessionId, error: error.message });
        res.status(500).json({ error: error.message || 'Falha ao apagar status.' });
    }
});

router.get('/:sessionId/status/list', validateSessionParam, requireConnection, (req, res) => {
    try {
        const { participant, fromMe, limit } = req.query || {};
        const result = whatsapp.listStatuses(req.params.sessionId, { participant, fromMe, limit });
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message || 'Falha ao listar status.' });
    }
});

router.post('/:sessionId/status/read', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { messageId, participant, keys } = req.body || {};
        const result = await whatsapp.readStatus(req.params.sessionId, { messageId, participant, keys });
        res.json(result);
    } catch (error) {
        const statusCode = error.message?.includes('Informe') || error.message?.includes('inválido') ? 400 : 500;
        res.status(statusCode).json({ error: error.message || 'Falha ao marcar status como visualizado.' });
    }
});

router.post('/:sessionId/status/react', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { messageId, participant, emoji } = req.body || {};
        // P2-1: `messageId`/`participant` precisam ser texto/JID (não objeto/array).
        const safeMessageId = toSafeString(messageId);
        const safeParticipant = toSafeString(participant);
        if (!safeMessageId || !safeParticipant || !emoji) {
            return res.status(400).json({ error: 'Parâmetros "messageId", "participant" e "emoji" são obrigatórios.' });
        }
        const result = await whatsapp.reactStatus(req.params.sessionId, { messageId: safeMessageId, participant: safeParticipant, emoji });
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message || 'Falha ao reagir ao status.' });
    }
});

router.get('/:sessionId/status/privacy', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const result = await whatsapp.getStatusPrivacy(req.params.sessionId);
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message || 'Falha ao consultar privacidade de status.' });
    }
});

async function handleUpdateStatusPrivacy(req, res) {
    try {
        const value = req.body?.value ?? req.body?.status ?? req.body?.privacy;
        if (!value) {
            return res.status(400).json({ error: 'O parâmetro "value" é obrigatório (all, contacts, contact_blacklist, none).' });
        }
        const result = await whatsapp.updateStatusPrivacy(req.params.sessionId, value);
        res.json(result);
    } catch (error) {
        const statusCode = error.message?.includes('Valor inválido') ? 400 : 500;
        res.status(statusCode).json({ error: error.message || 'Falha ao atualizar privacidade de status.' });
    }
}
router.put('/:sessionId/status/privacy', validateSessionParam, requireConnection, handleUpdateStatusPrivacy);
router.post('/:sessionId/status/privacy', validateSessionParam, requireConnection, handleUpdateStatusPrivacy);

async function handleUpdateProfileStatus(req, res) {
    try {
        const { status } = req.body || {};
        if (status === undefined || status === null) {
            return res.status(400).json({ error: 'O parâmetro "status" é obrigatório.' });
        }
        const result = await whatsapp.updateProfileStatus(req.params.sessionId, status);
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message || 'Falha ao atualizar recado/status do perfil.' });
    }
}
router.post('/:sessionId/profile/status', validateSessionParam, requireConnection, handleUpdateProfileStatus);
router.put('/:sessionId/profile/status', validateSessionParam, requireConnection, handleUpdateProfileStatus);

router.get('/:sessionId/profile/status', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { phone, number } = req.query || {};
        const result = await whatsapp.fetchProfileStatus(req.params.sessionId, phone || number || null);
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message || 'Falha ao consultar recado/status do perfil.' });
    }
});

router.get('/:sessionId/profile/status/:phone', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const result = await whatsapp.fetchProfileStatus(req.params.sessionId, req.params.phone);
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message || 'Falha ao consultar recado/status do perfil.' });
    }
});

router.post('/:sessionId/profile/status/fetch', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { phone, number, numbers } = req.body || {};
        const target = numbers ?? phone ?? number ?? null;
        const result = await whatsapp.fetchProfileStatus(req.params.sessionId, target);
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message || 'Falha ao consultar recado/status do perfil.' });
    }
});

module.exports = router;
