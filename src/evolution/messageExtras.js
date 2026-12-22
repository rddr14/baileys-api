const express = require('express');
const router = express.Router();
const { formatJid } = require('../http/jid');
const { ValidationCollector, toSafeString, hasJidSuffix: hasJidSuffixFn } = require('../http/validation');
const { whatsapp, requireConnection, resolveJid, validateInstanceParam } = require('./shared');
const { bulkLimiter } = require('../http/rateLimit');
const { getAggregateVotesInPollMessage } = require('@whiskeysockets/baileys');
const { createContext } = require('../services/context');
const messaging = require('../services/messaging');

// P3-3A (M-4, M-5): extras de mensagem na camada Evolution. Sub-router próprio
// para manter `evolution/chats.js` ≤ 350 linhas. Montado logo após `chats`,
// preservando a ordem histórica das demais rotas.

/** Resolve o JID a partir de `key.remoteJid`/`number`, preservando sufixos (`@lid`, `@g.us`). */
function resolveTargetJid(v, number, key, message) {
    const keyJid = v.optionalString('remoteJid', key?.remoteJid);
    if (keyJid) return keyJid;
    const hasSuffix = typeof number === 'string' && hasJidSuffixFn(number);
    const jid = hasSuffix ? toSafeString(number) : formatJid(number);
    if (!jid) v.details.push({ field: 'number', message });
    return jid;
}

// POST /chat/updateMessage/:instance
router.post('/chat/updateMessage/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { number, key, text, messageId } = req.body || {};
        const v = new ValidationCollector('Informe "key" ou "number" e "text".');
        const jid = resolveTargetJid(v, number, key, 'Informe "key" ou "number" e "text".');
        const id = toSafeString(messageId) || toSafeString(key?.id);
        const safeText = v.requireString('text', text, 'Informe "key" ou "number" e "text".');
        if (!id) v.details.push({ field: 'messageId', message: 'Informe o id da mensagem (key.id).' });
        if (v.hasErrors) return v.respond(res);

        const sock = createContext(whatsapp, req.params.instance).socket;
        const editKey = { ...(key && typeof key === 'object' ? key : {}), id, remoteJid: jid };
        const result = await messaging.editMessage(sock, jid, { text: safeText, key: editKey });
        res.json(result);
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST /chat/deleteMessageForEveryone/:instance
router.post('/chat/deleteMessageForEveryone/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { number, key, messageId } = req.body || {};
        const v = new ValidationCollector('Informe "key" ou "number" e o id da mensagem.');
        const jid = resolveTargetJid(v, number, key, 'Informe "key" ou "number" e o id da mensagem.');
        const id = toSafeString(messageId) || toSafeString(key?.id);
        if (!id) v.details.push({ field: 'messageId', message: 'Informe o id da mensagem (key.id).' });
        if (v.hasErrors) return v.respond(res);

        const sock = createContext(whatsapp, req.params.instance).socket;
        const deleteKey = { ...(key && typeof key === 'object' ? key : {}), id, remoteJid: jid };
        const result = await messaging.deleteMessageForEveryone(sock, jid, { key: deleteKey });
        res.json(result);
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST /message/getPollVote/:instance
router.post('/message/getPollVote/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { messageId, message } = req.body || {};
        const v = new ValidationCollector('Informe o id da mensagem da enquete.');
        const id = toSafeString(messageId) || toSafeString(message?.key?.id);
        if (!id) v.details.push({ field: 'messageId', message: 'Informe o id da mensagem da enquete.' });
        if (v.hasErrors) return v.respond(res);

        const ctx = createContext(whatsapp, req.params.instance);
        const stored = whatsapp.findMessageById(ctx.sessionId, id);
        if (!stored) {
            return res.status(404).json({ status: 'ERROR', message: 'Mensagem não encontrada no cache.' });
        }
        const meId = ctx.socket?.user?.id;
        const votes = messaging.getPollVote(stored, getAggregateVotesInPollMessage, meId);
        res.json({ votes });
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST /message/sendSticker/:instance (P3-3B / M-3)
router.post('/message/sendSticker/:instance', validateInstanceParam, requireConnection, bulkLimiter, async (req, res) => {
    try {
        const { number, sticker } = req.body || {};
        const v = new ValidationCollector('Parâmetros "number" e "sticker" são obrigatórios.');
        const target = v.requireTarget('number', number, 'Parâmetro "number" é obrigatório e válido.');
        const source = v.requireString('sticker', sticker, 'Parâmetro "sticker" (URL ou base64) é obrigatório.');
        if (v.hasErrors) return v.respond(res);

        const sock = createContext(whatsapp, req.params.instance).socket;
        const jid = await resolveJid(sock, target);
        const buffer = await messaging.readMediaSource(source);
        const result = await messaging.sendSticker(sock, jid, buffer);
        res.json(result);
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST /message/sendPtv/:instance (P3-3B / M-3)
router.post('/message/sendPtv/:instance', validateInstanceParam, requireConnection, bulkLimiter, async (req, res) => {
    try {
        const { number, video, media } = req.body || {};
        const v = new ValidationCollector('Parâmetros "number" e "video" são obrigatórios.');
        const target = v.requireTarget('number', number, 'Parâmetro "number" é obrigatório e válido.');
        const source = v.requireString('video', video ?? media, 'Parâmetro "video" (URL ou base64) é obrigatório.');
        if (v.hasErrors) return v.respond(res);

        const sock = createContext(whatsapp, req.params.instance).socket;
        const jid = await resolveJid(sock, target);
        const buffer = await messaging.readMediaSource(source);
        const result = await messaging.sendPtv(sock, jid, buffer);
        res.json(result);
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

module.exports = router;
