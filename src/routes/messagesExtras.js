const express = require('express');
const whatsapp = require('../whatsapp');
const { createRequireConnection, createValidateSessionParam } = require('../http/middlewares');
const { ValidationCollector, toPhoneJid } = require('../http/validation');
const { resolveJid } = require('../http/jid');
const { getAggregateVotesInPollMessage } = require('@whiskeysockets/baileys');
const { bulkLimiter } = require('../http/rateLimit');
const { createContext } = require('../services/context');
const messaging = require('../services/messaging');

// P3-3A (M-4, M-5): extras de mensagem em sub-router próprio para manter
// `routes/messages.js` ≤ 350 linhas. Montado logo após `messages.restRouter`,
// preservando a ordem histórica das demais rotas.
const validateSessionParam = createValidateSessionParam({ paramName: 'sessionId', entityLabel: 'Sessão' });
const requireConnection = createRequireConnection(
    { paramName: 'sessionId', entityLabel: 'Sessão' },
    { getSocket: whatsapp.getSocket, getStatus: whatsapp.getStatus }
);

const router = express.Router();

router.post('/:sessionId/messages/edit', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { number, messageId, text } = req.body || {};
        const v = new ValidationCollector('Faltando "number", "messageId" ou "text".');
        const jid = toPhoneJid(v.requireTarget('number', number, 'Faltando "number", "messageId" ou "text".', { allowJid: true }));
        const safeMessageId = v.requireString('messageId', messageId, 'Faltando "number", "messageId" ou "text".');
        const safeText = v.requireString('text', text, 'Faltando "number", "messageId" ou "text".');
        if (v.hasErrors) return v.respond(res);

        const sock = createContext(whatsapp, req.params.sessionId).socket;
        const result = await messaging.editMessage(sock, jid, {
            text: safeText,
            key: { id: safeMessageId, remoteJid: jid, fromMe: true }
        });
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ error: 'Falha ao editar mensagem.' });
    }
});

router.post('/:sessionId/messages/delete', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { number, messageId } = req.body || {};
        const v = new ValidationCollector('Faltando "number" ou "messageId".');
        const jid = toPhoneJid(v.requireTarget('number', number, 'Faltando "number" ou "messageId".', { allowJid: true }));
        const safeMessageId = v.requireString('messageId', messageId, 'Faltando "number" ou "messageId".');
        if (v.hasErrors) return v.respond(res);

        const sock = createContext(whatsapp, req.params.sessionId).socket;
        const result = await messaging.deleteMessageForEveryone(sock, jid, {
            key: { id: safeMessageId, remoteJid: jid, fromMe: true }
        });
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ error: 'Falha ao apagar mensagem.' });
    }
});

router.post('/:sessionId/messages/poll-votes', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { number, messageId } = req.body || {};
        const v = new ValidationCollector('Faltando "number" ou "messageId".');
        v.requireTarget('number', number, 'Faltando "number" ou "messageId".', { allowJid: true });
        const safeMessageId = v.requireString('messageId', messageId, 'Faltando "number" ou "messageId".');
        if (v.hasErrors) return v.respond(res);

        const ctx = createContext(whatsapp, req.params.sessionId);
        const stored = whatsapp.findMessageById(ctx.sessionId, safeMessageId);
        if (!stored) {
            return res.status(404).json({ success: false, error: 'Mensagem não encontrada no cache.' });
        }
        const meId = ctx.socket?.user?.id;
        const votes = messaging.getPollVote(stored, getAggregateVotesInPollMessage, meId);
        res.json({ success: true, votes });
    } catch (error) {
        res.status(500).json({ error: 'Falha ao obter votos da enquete.' });
    }
});

// P3-3B (M-3): sticker e vídeo redondo (PTV) com mídia via URL (anti-SSRF) ou
// base64. Sob rate limit `bulk`, como os demais envios em massa.
router.post('/:sessionId/messages/sticker', validateSessionParam, requireConnection, bulkLimiter, async (req, res) => {
    try {
        const { number, media, base64 } = req.body || {};
        const v = new ValidationCollector('Faltando "number" ou a mídia do sticker.');
        const target = v.requireTarget('number', number, 'Faltando "number" ou a mídia do sticker.');
        const source = v.requireString('media', media ?? base64, 'Faltando "number" ou a mídia do sticker.');
        if (v.hasErrors) return v.respond(res);

        const sock = createContext(whatsapp, req.params.sessionId).socket;
        let jid;
        try {
            jid = await resolveJid(sock, target);
        } catch (e) {
            return res.status(422).json({ success: false, error: e.message });
        }

        const buffer = await messaging.readMediaSource(source);
        const result = await messaging.sendSticker(sock, jid, buffer);
        res.json({ success: true, resolvedJid: jid, result });
    } catch (error) {
        res.status(500).json({ error: 'Falha ao enviar sticker.' });
    }
});

router.post('/:sessionId/messages/ptv', validateSessionParam, requireConnection, bulkLimiter, async (req, res) => {
    try {
        const { number, media, base64 } = req.body || {};
        const v = new ValidationCollector('Faltando "number" ou a mídia do vídeo redondo.');
        const target = v.requireTarget('number', number, 'Faltando "number" ou a mídia do vídeo redondo.');
        const source = v.requireString('media', media ?? base64, 'Faltando "number" ou a mídia do vídeo redondo.');
        if (v.hasErrors) return v.respond(res);

        const sock = createContext(whatsapp, req.params.sessionId).socket;
        let jid;
        try {
            jid = await resolveJid(sock, target);
        } catch (e) {
            return res.status(422).json({ success: false, error: e.message });
        }

        const buffer = await messaging.readMediaSource(source);
        const result = await messaging.sendPtv(sock, jid, buffer);
        res.json({ success: true, resolvedJid: jid, result });
    } catch (error) {
        res.status(500).json({ error: 'Falha ao enviar vídeo redondo.' });
    }
});

module.exports = router;
