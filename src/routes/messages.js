const express = require('express');
const fs = require('fs');
const whatsapp = require('../whatsapp');
const { createRequireConnection, createValidateSessionParam } = require('../http/middlewares');
const { uploadSingle, cleanupRequestUploads } = require('../http/uploads');
const { resolveJid } = require('../http/jid');
const { logger } = require('../utils/logger');

const validateSessionParam = createValidateSessionParam({ paramName: 'sessionId', entityLabel: 'Sessão' });
const requireConnection = createRequireConnection(
    { paramName: 'sessionId', entityLabel: 'Sessão' },
    { getSocket: whatsapp.getSocket, getStatus: whatsapp.getStatus }
);

// ==========================================
// 3. ROTAS DE MENSAGENS E INTERAÇÕES
// ==========================================

const textMediaRouter = express.Router();

textMediaRouter.post('/:sessionId/messages/text', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { number, message, quotedId, typingDelay } = req.body;
        if (!number || !message) {
            return res.status(400).json({ error: 'Faltando "number" ou "message".' });
        }

        const sock = whatsapp.getSocket(req.params.sessionId);
        
        // Valida e corrige o JID via WhatsApp
        let jid;
        try {
            jid = await resolveJid(sock, number);
        } catch (e) {
            return res.status(422).json({ success: false, error: e.message });
        }

        // Se informou typingDelay (em ms), simula o digitando com log de tempo
        if (typingDelay && parseInt(typingDelay, 10) > 0) {
            const delayMs = parseInt(typingDelay, 10);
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
        const { number, caption, type, quotedId, ptt, base64 } = req.body;
        const file = req.file;

        if (!number || (!file && !base64)) {
            return res.status(400).json({ error: 'Faltando "number" ou o arquivo (file/base64).' });
        }

        const sock = whatsapp.getSocket(req.params.sessionId);

        // Valida e corrige o JID via WhatsApp
        let jid;
        try {
            jid = await resolveJid(sock, number);
        } catch (e) {
            return res.status(422).json({ success: false, error: e.message });
        }
        
        console.log(`[${req.params.sessionId}] Enviando mídia para JID resolvido: ${jid}`);
        
        let buffer, mimetype, fileName;

        if (base64) {
            const rawBase64 = String(base64);
            const cleanBase64 = rawBase64.includes(';base64,') ? rawBase64.split(';base64,')[1] : rawBase64;
            buffer = Buffer.from(cleanBase64, 'base64');
            mimetype = req.body.mimetype || 'application/octet-stream';
            fileName = req.body.fileName || req.body.filename || 'arquivo';
        } else {
            buffer = fs.readFileSync(file.path);
            mimetype = file.mimetype;
            fileName = file.originalname;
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

const presenceRouter = express.Router();

presenceRouter.post('/:sessionId/presence', validateSessionParam, requireConnection, async (req, res) => {
    const startTime = Date.now();
    try {
        const { number, action = 'composing', duration, wait = false } = req.body;
        const jid = number.includes('@s.whatsapp.net') ? number : `${number}@s.whatsapp.net`;
        const sock = whatsapp.getSocket(req.params.sessionId);
        const parsedDuration = duration ? parseInt(duration, 10) : null;
        
        console.log(`\n================ [PRESENCE UPDATE INÍCIO] ================`);
        console.log(`[${req.params.sessionId}] Destino : ${jid}`);
        console.log(`[${req.params.sessionId}] Ação    : ${action}`);
        console.log(`[${req.params.sessionId}] Duração solicitada no payload: ${parsedDuration !== null ? parsedDuration + ' ms' : 'indefinida (padrão WhatsApp)'}`);
        console.log(`[${req.params.sessionId}] Modo de espera (wait): ${wait ? 'SIM (síncrono)' : 'NÃO (assíncrono em background)'}`);
        console.log(`[${req.params.sessionId}] Horário : ${new Date().toISOString()}`);

        await sock.sendPresenceUpdate(action, jid);
        console.log(`[${req.params.sessionId}] Status "${action}" enviado com sucesso ao WhatsApp.`);

        if (parsedDuration && parsedDuration > 0) {
            if (wait) {
                // Se wait=true, a requisição aguarda o tempo todo antes de responder
                await new Promise(resolve => setTimeout(resolve, parsedDuration));
                await sock.sendPresenceUpdate('paused', jid).catch(() => {});
                const elapsed = Date.now() - startTime;
                console.log(`[${req.params.sessionId}] Status "paused" enviado. Ficou "${action}" por exatamente: ${elapsed} ms.`);
                console.log(`================ [PRESENCE UPDATE FIM] ================\n`);
                return res.json({ success: true, action, durationMs: parsedDuration, elapsedMs: elapsed });
            } else {
                // Assíncrono com setTimeout
                setTimeout(async () => {
                    try {
                        await sock.sendPresenceUpdate('paused', jid);
                        const elapsed = Date.now() - startTime;
                        console.log(`[${req.params.sessionId}] Status "paused" enviado após timeout. Ficou "${action}" por: ${elapsed} ms.`);
                        console.log(`================ [PRESENCE UPDATE FIM] ================\n`);
                    } catch (err) {
                        console.error(`[${req.params.sessionId}] Erro ao pausar presença:`, err.message);
                    }
                }, parsedDuration);
            }
        } else {
            console.log(`================ [PRESENCE UPDATE FIM (sem duration)] ================\n`);
        }

        res.json({ success: true, action, durationMs: parsedDuration });
    } catch (error) {
        console.error(`[${req.params.sessionId}] Falha no sendPresenceUpdate:`, error);
        res.status(500).json({ error: error.message || 'Falha ao atualizar presença.' });
    }
});

// ==========================================
// DEMAIS MENSAGENS E INTERAÇÕES
// ==========================================

const restRouter = express.Router();

restRouter.post('/:sessionId/messages/location', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { number, lat, lng, name, address } = req.body;
        if (!number || lat === undefined || lng === undefined) {
            return res.status(400).json({ error: 'Faltando "number", "lat" ou "lng".' });
        }
        const sock = whatsapp.getSocket(req.params.sessionId);
        
        // Valida e corrige o JID via WhatsApp (essencial para números do Brasil com/sem 9)
        let jid;
        try {
            jid = await resolveJid(sock, number);
        } catch (e) {
            return res.status(422).json({ success: false, error: e.message });
        }
        
        console.log(`[${req.params.sessionId}] Enviando localização para JID resolvido: ${jid}`);
        const result = await sock.sendMessage(jid, { 
            location: { degreesLatitude: Number(lat), degreesLongitude: Number(lng), name: name || '', address: address || '' } 
        });
        res.json({ success: true, resolvedJid: jid, result });
    } catch (error) {
        res.status(500).json({ error: 'Falha ao enviar localização.', detail: error.message });
    }
});

// Envia enquete interativa
restRouter.post('/:sessionId/messages/poll', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { number, name, values, selectableCount = 1 } = req.body;
        if (!number || !name || !Array.isArray(values) || values.length < 2) {
            return res.status(400).json({ error: 'Faltando number, name da enquete ou array de opções (mínimo 2).' });
        }
        const sock = whatsapp.getSocket(req.params.sessionId);
        let jid;
        try {
            jid = await resolveJid(sock, number);
        } catch (e) {
            return res.status(422).json({ success: false, error: e.message });
        }
        const result = await sock.sendMessage(jid, {
            poll: {
                name: name,
                values: values,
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
        const { number, contactName, contactPhone } = req.body;
        if (!number || !contactName || !contactPhone) {
            return res.status(400).json({ error: 'Faltando number, contactName ou contactPhone.' });
        }
        const sock = whatsapp.getSocket(req.params.sessionId);
        let jid;
        try {
            jid = await resolveJid(sock, number);
        } catch (e) {
            return res.status(422).json({ success: false, error: e.message });
        }
        const cleanContact = contactPhone.replace(/[^0-9]/g, '');
        const vcard = `BEGIN:VCARD\nVERSION:3.0\nFN:${contactName}\nTEL;type=CELL;type=VOICE;waid=${cleanContact}:+${cleanContact}\nEND:VCARD`;
        const result = await sock.sendMessage(jid, {
            contacts: {
                displayName: contactName,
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
        const { number, messageId, emoji } = req.body;
        const jid = number.includes('@s.whatsapp.net') ? number : `${number}@s.whatsapp.net`;
        const sock = whatsapp.getSocket(req.params.sessionId);
        
        const result = await sock.sendMessage(jid, { 
            react: { text: emoji, key: { id: messageId, remoteJid: jid } } 
        });
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ error: 'Falha ao reagir.' });
    }
});

restRouter.post('/:sessionId/messages/read', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { number, messageId } = req.body;
        const jid = number.includes('@s.whatsapp.net') ? number : `${number}@s.whatsapp.net`;
        const sock = whatsapp.getSocket(req.params.sessionId);
        
        await sock.readMessages([{ remoteJid: jid, id: messageId, participant: jid }]);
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
