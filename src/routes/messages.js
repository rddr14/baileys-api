const express = require('express');
const fs = require('fs');
const whatsapp = require('../whatsapp');
const { createRequireConnection, createValidateSessionParam } = require('../http/middlewares');
const { uploadSingle, cleanupRequestUploads } = require('../http/uploads');
const { resolveJid } = require('../http/jid');
const { ValidationCollector, toPhoneJid, digitsOnly, toSafeString } = require('../http/validation');
const { delayLimits } = require('../http/validationLimits');
const { logger } = require('../utils/logger');

const validateSessionParam = createValidateSessionParam({ paramName: 'sessionId', entityLabel: 'Sessão' });
const requireConnection = createRequireConnection(
    { paramName: 'sessionId', entityLabel: 'Sessão' },
    { getSocket: whatsapp.getSocket, getStatus: whatsapp.getStatus }
);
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

        const sock = whatsapp.getSocket(req.params.sessionId);
        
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
            logger.debug('messages.typing_start', { sessionId: req.params.sessionId, delayMs });
            await sock.sendPresenceUpdate('composing', jid);
            await new Promise(resolve => setTimeout(resolve, delayMs));
            await sock.sendPresenceUpdate('paused', jid).catch(() => {});
            logger.debug('messages.typing_end', {
                sessionId: req.params.sessionId,
                durationMs: Date.now() - startTyping
            });
        }

        logger.debug('messages.text_sending', { sessionId: req.params.sessionId });
        // Baileys 7.x exige o conteúdo (.message) da mensagem citada; um objeto
        // "quoted" só com key dispara "Cannot read properties of undefined (reading 'undefined')".
        // Buscamos a mensagem original no store e só citamos se conseguirmos resolvê-la.
        let options = {};
        if (quotedId) {
            const quotedMsg = whatsapp.findMessageById(req.params.sessionId, quotedId);
            if (quotedMsg && quotedMsg.message) {
                options = { quoted: quotedMsg };
            } else {
                logger.warn('messages.quoted_not_found', { sessionId: req.params.sessionId, quotedId });
            }
        }

        const result = await sock.sendMessage(jid, { text: message }, options);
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

        const sock = whatsapp.getSocket(req.params.sessionId);

        // Valida e corrige o JID via WhatsApp
        let jid;
        try {
            jid = await resolveJid(sock, target);
        } catch (e) {
            return res.status(422).json({ success: false, error: e.message });
        }
        
        console.log(`[${req.params.sessionId}] Enviando mídia para JID resolvido: ${jid}`);
        
        let buffer, mimetype, fileName;

        if (file) {
            buffer = fs.readFileSync(file.path);
            mimetype = file.mimetype;
            fileName = file.originalname;
        } else if (hasInlineBase64) {
            const rawBase64 = String(base64);
            const cleanBase64 = rawBase64.includes(';base64,') ? rawBase64.split(';base64,')[1] : rawBase64;
            buffer = Buffer.from(cleanBase64, 'base64');
            mimetype = req.body.mimetype || 'application/octet-stream';
            fileName = req.body.fileName || req.body.filename || 'arquivo';
        } else {
            // P2-1: tolera multipart com `file` apenas textual (sem `req.file`).
            buffer = Buffer.alloc(0);
            mimetype = req.body.mimetype || 'application/octet-stream';
            fileName = req.body.fileName || req.body.filename || String(req.body.file);
        }
        
        const messagePayload = {};
        const mediaType = type || 'document';

        if (mediaType === 'image') {
            messagePayload.image = buffer;
            if (mimetype && mimetype !== 'application/octet-stream') messagePayload.mimetype = mimetype;
            if (caption) messagePayload.caption = caption;
        } else if (mediaType === 'video') {
            messagePayload.video = buffer;
            if (mimetype && mimetype !== 'application/octet-stream') messagePayload.mimetype = mimetype;
            if (caption) messagePayload.caption = caption;
        } else if (mediaType === 'audio') {
            messagePayload.audio = buffer;
            if (mimetype && mimetype !== 'application/octet-stream') messagePayload.mimetype = mimetype;
            if (ptt === true || ptt === 'true' || ptt === '1' || ptt === 1) messagePayload.ptt = true;
        } else {
            messagePayload.document = buffer;
            if (mimetype) messagePayload.mimetype = mimetype;
            if (fileName) messagePayload.fileName = fileName;
            if (caption) messagePayload.caption = caption;
        }

        // Mesmo cuidado do messages/text: quoted exige o conteúdo (.message) da original.
        let options = {};
        if (quotedId) {
            const quotedMsg = whatsapp.findMessageById(req.params.sessionId, quotedId);
            if (quotedMsg && quotedMsg.message) {
                options = { quoted: quotedMsg };
            } else {
                console.warn(`[${req.params.sessionId}] quotedId ${quotedId} não encontrado no store; enviando mídia sem citação.`);
            }
        }
        const result = await sock.sendMessage(jid, messagePayload, options);

        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ error: 'Falha ao enviar mídia.' });
    } finally {
        // Garante remoção do temporário mesmo em erro de validação/envio.
        cleanupRequestUploads(req);
    }
});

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

        const sock = whatsapp.getSocket(req.params.sessionId);
        
        // Valida e corrige o JID via WhatsApp (essencial para números do Brasil com/sem 9)
        let jid;
        try {
            jid = await resolveJid(sock, target);
        } catch (e) {
            return res.status(422).json({ success: false, error: e.message });
        }
        
        console.log(`[${req.params.sessionId}] Enviando localização para JID resolvido: ${jid}`);
        const result = await sock.sendMessage(jid, { 
            location: { degreesLatitude: latitude, degreesLongitude: longitude, name: name || '', address: address || '' } 
        });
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

        const sock = whatsapp.getSocket(req.params.sessionId);
        let jid;
        try {
            jid = await resolveJid(sock, target);
        } catch (e) {
            return res.status(422).json({ success: false, error: e.message });
        }
        const result = await sock.sendMessage(jid, {
            poll: {
                name: pollName,
                values: options,
                selectableCount: Number(selectableCount) || 1
            }
        });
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

        const sock = whatsapp.getSocket(req.params.sessionId);
        let jid;
        try {
            jid = await resolveJid(sock, target);
        } catch (e) {
            return res.status(422).json({ success: false, error: e.message });
        }
        const vcard = `BEGIN:VCARD\nVERSION:3.0\nFN:${safeName}\nTEL;type=CELL;type=VOICE;waid=${cleanContact}:+${cleanContact}\nEND:VCARD`;
        const result = await sock.sendMessage(jid, {
            contacts: {
                displayName: safeName,
                contacts: [{ vcard }]
            }
        });
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ error: 'Falha ao enviar contato.', detail: error.message });
    }
});

restRouter.post('/:sessionId/messages/react', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { number, messageId, emoji } = req.body || {};
        // P2-1: destinatário/messageId validados antes de montar o JID.
        const v = new ValidationCollector('Faltando "number" ou "messageId".');
        const jid = toPhoneJid(v.requireTarget('number', number, 'Faltando "number" ou "messageId".'));
        const safeMessageId = v.requireString('messageId', messageId, 'Faltando "number" ou "messageId".');
        if (v.hasErrors) return v.respond(res);

        const sock = whatsapp.getSocket(req.params.sessionId);
        
        const result = await sock.sendMessage(jid, { 
            react: { text: emoji, key: { id: safeMessageId, remoteJid: jid } } 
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
        const v = new ValidationCollector('Faltando "number" ou "messageId".');
        const jid = toPhoneJid(v.requireTarget('number', number, 'Faltando "number" ou "messageId".'));
        const safeMessageId = v.requireString('messageId', messageId, 'Faltando "number" ou "messageId".');
        if (v.hasErrors) return v.respond(res);

        const sock = whatsapp.getSocket(req.params.sessionId);
        
        await sock.readMessages([{ remoteJid: jid, id: safeMessageId, participant: jid }]);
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