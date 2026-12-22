const express = require('express');
const whatsapp = require('../whatsapp');
const { createRequireConnection, createValidateSessionParam } = require('../http/middlewares');
const { uploadSingle, cleanupRequestUploads } = require('../http/uploads');
const { resolveJid } = require('../http/jid');
const { ValidationCollector, toPhoneJid, digitsOnly, toSafeString } = require('../http/validation');
const { delayLimits } = require('../http/validationLimits');
const { logger } = require('../utils/logger');
const { createContext } = require('../services/context');
const messaging = require('../services/messaging');

const validateSessionParam = createValidateSessionParam({ paramName: 'sessionId', entityLabel: 'Sessão' });
const requireConnection = createRequireConnection(
    { paramName: 'sessionId', entityLabel: 'Sessão' },
    { getSocket: whatsapp.getSocket, getStatus: whatsapp.getStatus }
);

// P2-3: a montagem de conteúdo Baileys vem de `services/messaging`; os handlers
// abaixo são adaptadores finos (validação do contrato nativo + serialização).
const textMediaRouter = express.Router();
textMediaRouter.post('/:sessionId/messages/text', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { number, typingDelay } = req.body || {};
        const quotedId = toSafeString(req.body?.quotedId);
        // P2-1: normalização defensiva (null/objeto/array/número não travam o handler).
        const v = new ValidationCollector('Faltando "number" ou "message".');
        const target = v.requireTarget('number', number, 'Faltando "number" ou "message".');
        const message = v.requireString('message', req.body?.message, 'Faltando "number" ou "message".');
        const limits = delayLimits('typing');
        let delayMs = 0;
        if (typingDelay !== undefined && typingDelay !== null && typingDelay !== '') {
            delayMs = v.requireNumberInRange('typingDelay', typingDelay, {
                min: limits.min,
                max: limits.max,
                message: `"typingDelay" deve ser inteiro entre ${limits.min} e ${limits.max} ms.`
            }) || 0;
        }
        if (v.hasErrors) return v.respond(res);

        const ctx = createContext(whatsapp, req.params.sessionId);
        const sock = ctx.socket;

        // Valida e corrige o JID via WhatsApp
        let jid;
        try {
            jid = await resolveJid(sock, target);
        } catch (e) {
            return res.status(422).json({ success: false, error: e.message });
        }

        // Se informou typingDelay (em ms), simula o digitando com log de tempo
        if (delayMs > 0) {
            const startTyping = Date.now();
            logger.debug('messages.typing_start', { sessionId: ctx.sessionId, delayMs });
            await sock.sendPresenceUpdate('composing', jid);
            await new Promise(resolve => setTimeout(resolve, delayMs));
            await sock.sendPresenceUpdate('paused', jid).catch(() => {});
            logger.debug('messages.typing_end', {
                sessionId: ctx.sessionId,
                durationMs: Date.now() - startTyping
            });
        }

        logger.debug('messages.text_sending', { sessionId: ctx.sessionId });
        // Baileys 7.x exige o conteúdo (.message) da mensagem citada; citamos só
        // se conseguirmos resolvê-la no store.
        const options = messaging.resolveQuoted(
            (id) => whatsapp.findMessageById(ctx.sessionId, id),
            quotedId,
            (id) => logger.warn('messages.quoted_not_found', { sessionId: ctx.sessionId, quotedId: id })
        );

        const result = await messaging.sendText(sock, jid, message, { options });
        res.json({ success: true, resolvedJid: jid, result });
    } catch (error) {
        // P1-3: NUNCA logar `req.body` (contém telefone e texto = PII).
        logger.error('messages.text_failed', {
            sessionId: req.params.sessionId,
            error: error.message
        });
        res.status(500).json({ error: 'Falha ao enviar mensagem.', detail: error.message });
    }
});

textMediaRouter.post('/:sessionId/messages/media', validateSessionParam, requireConnection, uploadSingle('file'), async (req, res) => {
    try {
        const { number, caption, type, quotedId, ptt, base64 } = req.body || {};
        const file = req.file;

        // P2-1: número normalizado com segurança; `null`/objeto/array → 400.
        const v = new ValidationCollector('Faltando "number" ou o arquivo (file/base64).');
        const target = v.requireTarget('number', number, 'Faltando "number" ou o arquivo (file/base64).');
        const hasInlineBase64 = Boolean(toSafeString(base64));
        const hasFilePart = Boolean(file) || toSafeString(req.body?.file) !== null;
        if (!hasFilePart && !hasInlineBase64) {
            v.details.push({ field: 'file', message: '"file" ou "base64" é obrigatório.' });
        }
        if (v.hasErrors) return v.respond(res);

        const ctx = createContext(whatsapp, req.params.sessionId);
        const sock = ctx.socket;

        // Valida e corrige o JID via WhatsApp
        let jid;
        try {
            jid = await resolveJid(sock, target);
        } catch (e) {
            return res.status(422).json({ success: false, error: e.message });
        }

        logger.info('messages.media_send', { sessionId: ctx.sessionId, jid });

        // Mídia do upload/base64/textual (precedência histórica do handler).
        const mediaInput = messaging.extractMediaInput({ file, base64, body: req.body });

        // Mesmo cuidado do messages/text: quoted exige o conteúdo (.message) da original.
        const options = messaging.resolveQuoted(
            (id) => whatsapp.findMessageById(ctx.sessionId, id),
            quotedId,
            (id) => logger.warn('messages.quoted_not_found', { sessionId: ctx.sessionId, quotedId: id })
        );

        const result = await messaging.sendMedia(sock, jid, mediaInput, {
            type: type || messaging.DEFAULT_MEDIA_TYPE,
            caption,
            ptt,
            options,
            mediaOptions: { includeMediaMimetype: true }
        });

        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ error: 'Falha ao enviar mídia.' });
    } finally {
        // Garante remoção do temporário mesmo em erro de validação/envio.
        cleanupRequestUploads(req);
    }
});

// ==========================================
// PRESENÇA
// ==========================================

// P2-1: rota movida para `routes/presence.js` (mantém `messages.js` ≤ 350 linhas).
const presenceRouter = require('./presence');

/**
 * P2-1: converte itens de enquete (array misto) em strings não vazias.
 * `null`/`undefined`/objetos são descartados (não viram "null"/"[object Object]").
 */
function coerceTextItems(values) {
    if (!Array.isArray(values)) return [];
    return values
        .map((item) => toSafeString(item))
        .filter((item) => item !== null);
}

// ==========================================
// DEMAIS MENSAGENS E INTERAÇÕES
// ==========================================

const restRouter = express.Router();

restRouter.post('/:sessionId/messages/location', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { number, lat, lng, name, address } = req.body || {};
        // P2-1: valida destinatário e coordenadas (sem `Number(null)` → 0).
        const v = new ValidationCollector('Faltando "number", "lat" ou "lng".');
        const target = v.requireTarget('number', number, 'Faltando "number", "lat" ou "lng".');
        const latitude = v.requireNumberInRange('lat', lat, { min: -90, max: 90, integer: false, message: '"lat" deve ser numérico entre -90 e 90.' });
        const longitude = v.requireNumberInRange('lng', lng, { min: -180, max: 180, integer: false, message: '"lng" deve ser numérico entre -180 e 180.' });
        if (v.hasErrors) return v.respond(res);

        const { sessionId, socket: sock } = createContext(whatsapp, req.params.sessionId);

        // Valida e corrige o JID via WhatsApp (essencial para números do Brasil com/sem 9)
        let jid;
        try {
            jid = await resolveJid(sock, target);
        } catch (e) {
            return res.status(422).json({ success: false, error: e.message });
        }

        logger.info('messages.location_send', { sessionId, jid });
        const result = await messaging.sendLocation(sock, jid, { latitude, longitude, name, address });
        res.json({ success: true, resolvedJid: jid, result });
    } catch (error) {
        res.status(500).json({ error: 'Falha ao enviar localização.', detail: error.message });
    }
});

// Envia enquete interativa
restRouter.post('/:sessionId/messages/poll', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { number, name, values, selectableCount = 1 } = req.body || {};
        // P2-1: `values` aceita array misto; itens inválidos viram string segura.
        const v = new ValidationCollector('Faltando number, name da enquete ou array de opções (mínimo 2).');
        const target = v.requireTarget('number', number, 'Faltando number, name da enquete ou array de opções (mínimo 2).');
        const pollName = v.requireString('name', name, 'Faltando number, name da enquete ou array de opções (mínimo 2).');
        const options = coerceTextItems(values);
        if (options.length < 2) {
            v.details.push({ field: 'values', message: 'Informe ao menos 2 opções de enquete válidas.' });
        }
        if (v.hasErrors) return v.respond(res);

        const sock = createContext(whatsapp, req.params.sessionId).socket;
        let jid;
        try {
            jid = await resolveJid(sock, target);
        } catch (e) {
            return res.status(422).json({ success: false, error: e.message });
        }
        const result = await messaging.sendPoll(sock, jid, { name: pollName, values: options, selectableCount });
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ error: 'Falha ao enviar enquete.', detail: error.message });
    }
});

// Envia vCard / Cartão de contato
restRouter.post('/:sessionId/messages/contact', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { number, contactName, contactPhone } = req.body || {};
        // P2-1: `contactPhone` normalizado antes de `.replace` (sem TypeError).
        const v = new ValidationCollector('Faltando number, contactName ou contactPhone.');
        const target = v.requireTarget('number', number, 'Faltando number, contactName ou contactPhone.');
        const safeName = v.requireString('contactName', contactName, 'Faltando number, contactName ou contactPhone.');
        const cleanContact = digitsOnly(contactPhone);
        if (!cleanContact) {
            v.details.push({ field: 'contactPhone', message: 'Faltando number, contactName ou contactPhone.' });
        }
        if (v.hasErrors) return v.respond(res);

        const sock = createContext(whatsapp, req.params.sessionId).socket;
        let jid;
        try {
            jid = await resolveJid(sock, target);
        } catch (e) {
            return res.status(422).json({ success: false, error: e.message });
        }
        const result = await messaging.sendContact(sock, jid, { name: safeName, phone: cleanContact });
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ error: 'Falha ao enviar contato.', detail: error.message });
    }
});

restRouter.post('/:sessionId/messages/react', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { number, messageId, emoji } = req.body || {};
        // P2-1: destinatário/messageId validados antes de montar o JID.
        // P3-1B (Q-5): `@lid` preservado (operação sobre mensagem existente).
        const v = new ValidationCollector('Faltando "number" ou "messageId".');
        const jid = toPhoneJid(v.requireTarget('number', number, 'Faltando "number" ou "messageId".', { allowJid: true }));
        const safeMessageId = v.requireString('messageId', messageId, 'Faltando "number" ou "messageId".');
        if (v.hasErrors) return v.respond(res);

        const sock = createContext(whatsapp, req.params.sessionId).socket;
        const result = await messaging.sendReaction(sock, jid, {
            emoji,
            key: { id: safeMessageId, remoteJid: jid }
        });
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ error: 'Falha ao reagir.' });
    }
});

restRouter.post('/:sessionId/messages/read', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { number, messageId } = req.body || {};
        // P2-1: destinatário/messageId validados antes de montar o JID.
        // P3-1B (Q-5): `@lid` preservado (operação sobre mensagem existente).
        const v = new ValidationCollector('Faltando "number" ou "messageId".');
        const jid = toPhoneJid(v.requireTarget('number', number, 'Faltando "number" ou "messageId".', { allowJid: true }));
        const safeMessageId = v.requireString('messageId', messageId, 'Faltando "number" ou "messageId".');
        if (v.hasErrors) return v.respond(res);

        const sock = createContext(whatsapp, req.params.sessionId).socket;
        await messaging.markAsRead(sock, [{ remoteJid: jid, id: safeMessageId, participant: jid }]);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: 'Falha ao marcar como lida.' });
    }
});

restRouter.get('/:sessionId/messages/download-media/:messageId', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const buffer = await whatsapp.downloadMedia(req.params.sessionId, req.params.messageId);
        const meta = whatsapp.getMessageMetadata(req.params.sessionId, req.params.messageId);
        res.json({
            success: true,
            base64: buffer.toString('base64'),
            mimetype: meta.mimetype || 'application/octet-stream',
            fileName: meta.fileName || null
        });
    } catch (error) {
        res.status(404).json({ error: error.message });
    }
});

module.exports = { textMediaRouter, presenceRouter, restRouter };
