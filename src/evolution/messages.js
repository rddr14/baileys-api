const express = require('express');
const router = express.Router();
const buttonsRouter = express.Router();
const { formatJid } = require('../http/jid');
const { downloadSafeBuffer } = require('../utils/ssrf');
const { whatsapp, requireConnection, resolveJid, resolveQuotedOption, validateInstanceParam } = require('./shared');

// ==========================================
// ENVIO DE MENSAGENS (Evolution Compat)
// ==========================================

// POST /message/sendText/:instance
router.post('/message/sendText/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { instance } = req.params;
        const { number, text, textMessage, message, options: msgOpts, delay, typingDelay } = req.body;
        const sock = whatsapp.getSocket(instance);
        const jid = await resolveJid(sock, number);

        const finalText = text ?? textMessage?.text ?? message ?? '';
        const delayMs = Number(delay ?? typingDelay ?? msgOpts?.delay ?? 0);

        if (delayMs > 0) {
            const safeDelay = Math.min(delayMs, 15000);
            await sock.sendPresenceUpdate('composing', jid).catch(() => { });
            await new Promise(resolve => setTimeout(resolve, safeDelay));
            await sock.sendPresenceUpdate('paused', jid).catch(() => { });
        }

        const options = resolveQuotedOption(instance, jid, req.body);
        const result = await sock.sendMessage(jid, { text: String(finalText) }, options);
        res.json(result);
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST /message/sendMedia/:instance
router.post('/message/sendMedia/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { instance } = req.params;
        const { number, mediatype, mimetype, caption, media, fileName, delay, options: msgOpts } = req.body;
        const sock = whatsapp.getSocket(instance);
        const jid = await resolveJid(sock, number);

        let buffer;
        if (media.startsWith('http://') || media.startsWith('https://')) {
            // Anti-SSRF: valida DNS/IP, timeout e tamanho máximo (modo estrito).
            buffer = (await downloadSafeBuffer(String(media))).buffer;
        } else {
            const base64Data = media.includes(';base64,') ? media.split(';base64,')[1] : media;
            buffer = Buffer.from(base64Data, 'base64');
        }

        const delayMs = Number(delay ?? msgOpts?.delay ?? 0);
        if (delayMs > 0) {
            const safeDelay = Math.min(delayMs, 15000);
            await sock.sendPresenceUpdate('composing', jid).catch(() => { });
            await new Promise(resolve => setTimeout(resolve, safeDelay));
            await sock.sendPresenceUpdate('paused', jid).catch(() => { });
        }

        const messagePayload = {};
        if (mediatype === 'image') {
            messagePayload.image = buffer;
            if (caption) messagePayload.caption = caption;
        } else if (mediatype === 'video') {
            messagePayload.video = buffer;
            if (caption) messagePayload.caption = caption;
        } else if (mediatype === 'audio') {
            messagePayload.audio = buffer;
            messagePayload.mimetype = mimetype || 'audio/ogg';
        } else {
            messagePayload.document = buffer;
            if (caption) messagePayload.caption = caption;
            if (fileName) messagePayload.fileName = fileName;
            if (mimetype) messagePayload.mimetype = mimetype;
        }

        const options = resolveQuotedOption(instance, jid, req.body);
        const result = await sock.sendMessage(jid, messagePayload, options);
        res.json(result);
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST /message/sendWhatsAppAudio/:instance
router.post('/message/sendWhatsAppAudio/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { instance } = req.params;
        const { number, audio, delay, options: msgOpts } = req.body;
        const sock = whatsapp.getSocket(instance);
        const jid = await resolveJid(sock, number);

        let buffer;
        if (audio.startsWith('http://') || audio.startsWith('https://')) {
            // Anti-SSRF: valida DNS/IP, timeout e tamanho máximo (modo estrito).
            buffer = (await downloadSafeBuffer(String(audio))).buffer;
        } else {
            const base64Data = audio.includes(';base64,') ? audio.split(';base64,')[1] : audio;
            buffer = Buffer.from(base64Data, 'base64');
        }

        const delayMs = Number(delay ?? msgOpts?.delay ?? 0);
        if (delayMs > 0) {
            const safeDelay = Math.min(delayMs, 15000);
            await sock.sendPresenceUpdate('recording', jid).catch(() => { });
            await new Promise(resolve => setTimeout(resolve, safeDelay));
            await sock.sendPresenceUpdate('paused', jid).catch(() => { });
        }

        const options = resolveQuotedOption(instance, jid, req.body);
        const result = await sock.sendMessage(jid, {
            audio: buffer,
            mimetype: 'audio/mp4',
            ptt: true
        }, options);
        res.json(result);
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST /message/sendLocation/:instance
router.post('/message/sendLocation/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { instance } = req.params;
        const { number, latitude, longitude, name, address } = req.body;
        const sock = whatsapp.getSocket(instance);
        const jid = await resolveJid(sock, number);

        const result = await sock.sendMessage(jid, {
            location: {
                degreesLatitude: Number(latitude),
                degreesLongitude: Number(longitude),
                name: name || '',
                address: address || ''
            }
        });
        res.json(result);
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST /message/sendContact/:instance
router.post('/message/sendContact/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { instance } = req.params;
        const { number, contact } = req.body;
        const sock = whatsapp.getSocket(instance);
        const jid = await resolveJid(sock, number);

        const contactsList = Array.isArray(contact) ? contact : [contact];
        const vcards = contactsList.map(c => {
            const cleanPhone = (c.phoneNumber || c.wuid || '').replace(/[^0-9]/g, '');
            return `BEGIN:VCARD\nVERSION:3.0\nFN:${c.fullName || cleanPhone}\nTEL;type=CELL;type=VOICE;waid=${cleanPhone}:+${cleanPhone}\nEND:VCARD`;
        });

        const result = await sock.sendMessage(jid, {
            contacts: {
                displayName: contactsList[0]?.fullName || 'Contato',
                contacts: vcards.map(vcard => ({ vcard }))
            }
        });
        res.json(result);
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST /message/sendPoll/:instance
router.post('/message/sendPoll/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { instance } = req.params;
        const { number, name, values, selectableCount } = req.body;
        const sock = whatsapp.getSocket(instance);
        const jid = await resolveJid(sock, number);

        const result = await sock.sendMessage(jid, {
            poll: {
                name: name || 'Enquete',
                values: Array.isArray(values) ? values : [],
                selectableCount: Number(selectableCount) || 1
            }
        });
        res.json(result);
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST /message/reaction/:instance
router.post('/message/reaction/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { instance } = req.params;
        const { reaction, key } = req.body;
        const sock = whatsapp.getSocket(instance);
        const jid = key?.remoteJid || formatJid(req.body.number);

        const result = await sock.sendMessage(jid, {
            react: {
                text: reaction,
                key: key
            }
        });
        res.json(result);
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST /message/forwardMessage/:instance & /message/forwardMessages/:instance
const handleForward = async (req, res) => {
    try {
        const { instance } = req.params;
        const { number, message, messages } = req.body;
        const sock = whatsapp.getSocket(instance);
        const jid = await resolveJid(sock, number);

        const msgObj = message || (Array.isArray(messages) ? messages[0] : null);
        const messageId = msgObj?.key?.id;

        const store = whatsapp.getStore(instance);
        let targetMsg = null;
        if (store) {
            for (const chatJid in store.messages) {
                targetMsg = store.messages[chatJid].find(m => m.key.id === messageId);
                if (targetMsg) break;
            }
        }

        if (targetMsg) {
            const forwardResult = await sock.sendMessage(jid, { forward: targetMsg });
            return res.json(forwardResult);
        } else {
            return res.status(404).json({ status: 'ERROR', message: 'Mensagem original não encontrada no cache para encaminhar.' });
        }
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
};
router.post('/message/forwardMessage/:instance', validateInstanceParam, requireConnection, handleForward);
router.post('/message/forwardMessages/:instance', validateInstanceParam, requireConnection, handleForward);

// POST /message/sendButtons/:instance (Compatível com proteção de Pix e 2FA)
buttonsRouter.post('/message/sendButtons/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { formatInteractiveButtons, buildInteractiveMessageContent, generateInteractiveMessage } = require('../http/buttons');
        const { instance } = req.params;
        const { number, title, description, body, footer, buttons, protectionMode, fallbackTimeoutMs } = req.body;
        const sock = whatsapp.getSocket(instance);
        const jid = await resolveJid(sock, number);

        const btnConfig = whatsapp.getButtonSettings(instance);
        const activeMode = protectionMode || btnConfig.mode || 'smart_fallback';
        const activeTimeout = Number(fallbackTimeoutMs) || btnConfig.fallbackTimeoutMs || 12000;
        const mainText = body || description || '';

        const rawButtons = Array.isArray(buttons) ? buttons : [];

        if (activeMode === 'text_only') {
            const mainMsg = await sock.sendMessage(jid, {
                text: [title ? `*${title}*` : '', mainText, footer ? `_${footer}_` : ''].filter(Boolean).join('\n\n')
            });
            for (const b of rawButtons.filter(x => x.type === 'copy' && (x.code || x.copyCode))) {
                await new Promise(r => setTimeout(r, 400));
                await sock.sendMessage(jid, { text: String(b.code || b.copyCode).trim() });
            }
            return res.json(mainMsg);
        }

        const formattedButtons = formatInteractiveButtons(rawButtons);

        const messageContent = buildInteractiveMessageContent({ title, body: mainText, footer, formattedButtons });

        const msg = generateInteractiveMessage(jid, messageContent, sock.user.id);

        await sock.relayMessage(jid, msg.message, {
            messageId: msg.key.id,
            additionalNodes: [{
                tag: 'biz',
                attrs: {},
                content: [{
                    tag: 'interactive',
                    attrs: { type: 'native_flow', v: '1' },
                    content: [{ tag: 'native_flow', attrs: { v: '9', name: 'mixed' } }]
                }]
            }]
        });

        if (activeMode === 'dual') {
            setTimeout(async () => {
                try {
                    for (const b of rawButtons.filter(x => x.type === 'copy' && (x.code || x.copyCode || x.text))) {
                        await new Promise(r => setTimeout(r, 400));
                        await sock.sendMessage(jid, { text: String(b.code || b.copyCode || b.text).trim() });
                    }
                } catch (_) { }
            }, 600);
        }

        if (activeMode === 'smart_fallback') {
            whatsapp.waitForDeliveryAck(instance, msg.key.id, activeTimeout).then(async (delivered) => {
                if (!delivered) {
                    await sock.sendMessage(jid, {
                        text: [title ? `*${title}*` : '', mainText, footer ? `_${footer}_` : ''].filter(Boolean).join('\n\n')
                    });
                    for (const b of rawButtons.filter(x => x.type === 'copy' && (x.code || x.copyCode || x.text))) {
                        await new Promise(r => setTimeout(r, 400));
                        await sock.sendMessage(jid, { text: String(b.code || b.copyCode || b.text).trim() });
                    }
                }
            });
        }

        res.json(msg);
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

module.exports = {
    router,
    buttonsRouter
};
