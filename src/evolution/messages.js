const express = require('express');
const router = express.Router();
const buttonsRouter = express.Router();
const { formatJid } = require('../http/jid');
const { downloadSafeBuffer } = require('../utils/ssrf');
const { ValidationCollector, toSafeString, hasJidSuffix: hasJidSuffixFn } = require('../http/validation');
const { delayLimits } = require('../http/validationLimits');
const { whatsapp, requireConnection, resolveJid, resolveQuotedOption, validateInstanceParam } = require('./shared');
const { bulkLimiter } = require('../http/rateLimit');
const { createContext } = require('../services/context');
const messaging = require('../services/messaging');

/**
 * P2-1: normaliza o atraso (ms) de envio. Aceita `number`/string numérica,
 * trata null/undefined/objeto como 0 (comportamento histórico de "sem delay")
 * e rejeita negativos/valores acima do teto antes de enfileirar timers.
 */
function readSendDelay(v, raw) {
    // P2-1: ausente/vazio ou tipo não numérico (objeto/bool) = sem delay (0,
    // igual ao histórico `Number(...)` → NaN). Números fora do teto ou strings
    // inválidas geram erro de validação no coletor.
    if (raw === undefined || raw === null || raw === '') return 0;
    const limits = delayLimits('typing');
    const parsed = v.normalizeOptionalNumber('delay', raw, {
        min: limits.min,
        max: limits.max,
        message: `"delay" deve ser inteiro entre ${limits.min} e ${limits.max} ms.`
    });
    return parsed || 0;
}

/** Lê URL/base64 de mídia; URLs passam pelo anti-SSRF (modo estrito). */
async function readMediaBuffer(source) {
    if (source.startsWith('http://') || source.startsWith('https://')) {
        return (await downloadSafeBuffer(String(source))).buffer;
    }
    return Buffer.from(messaging.stripBase64Prefix(source), 'base64');
}

// ==========================================
// ENVIO DE MENSAGENS (Evolution Compat)
// ==========================================

// POST /message/sendText/:instance
router.post('/message/sendText/:instance', validateInstanceParam, requireConnection, bulkLimiter, async (req, res) => {
    try {
        const { number, text, textMessage, message, options: msgOpts, delay, typingDelay } = req.body || {};
        // P2-1: destinatário/texto/atraso validados antes de tocar no socket.
        const v = new ValidationCollector('Parâmetros "number" e "text" são obrigatórios.');
        const target = v.requireTarget('number', number, 'Parâmetro "number" é obrigatório e válido.');
        const finalText = text ?? textMessage?.text ?? message ?? '';
        if (!toSafeString(finalText)) {
            v.details.push({ field: 'text', message: 'Parâmetro "text" obrigatório.' });
        }
        const delayMs = readSendDelay(v, delay ?? typingDelay ?? msgOpts?.delay ?? 0);
        if (v.hasErrors) return v.respond(res);

        const sock = createContext(whatsapp, req.params.instance).socket;
        const jid = await resolveJid(sock, target);

        const options = resolveQuotedOption(req.params.instance, jid, req.body);
        const result = await messaging.sendText(sock, jid, String(finalText), {
            options,
            typing: Math.min(delayMs, delayLimits('typing').max)
        });
        res.json(result);
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST /message/sendMedia/:instance
router.post('/message/sendMedia/:instance', validateInstanceParam, requireConnection, bulkLimiter, async (req, res) => {
    try {
        const { number, mediatype, mimetype, caption, media, fileName, delay, options: msgOpts } = req.body || {};
        // P2-1: destinatário/mídia validados (sem `.startsWith` em null/objeto).
        const v = new ValidationCollector('Parâmetros "number" e "media" são obrigatórios.');
        const target = v.requireTarget('number', number, 'Parâmetro "number" é obrigatório e válido.');
        const mediaSource = v.requireString('media', media, 'Parâmetro "media" (URL ou base64) é obrigatório.');
        const delayMs = readSendDelay(v, delay ?? msgOpts?.delay ?? 0);
        if (v.hasErrors) return v.respond(res);

        const sock = createContext(whatsapp, req.params.instance).socket;
        const jid = await resolveJid(sock, target);

        const buffer = await readMediaBuffer(mediaSource);
        // Evolution: image/video NÃO enviam mimetype (diferença histórica da nativa).
        const options = resolveQuotedOption(req.params.instance, jid, req.body);
        const result = await messaging.sendMedia(sock, jid, { buffer, mimetype, fileName }, {
            type: mediatype,
            caption,
            options,
            typing: Math.min(delayMs, delayLimits('typing').max),
            mediaOptions: { includeMediaMimetype: false, audioMimetype: mimetype || 'audio/ogg' }
        });
        res.json(result);
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST /message/sendWhatsAppAudio/:instance
router.post('/message/sendWhatsAppAudio/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { number, audio, delay, options: msgOpts } = req.body || {};
        // P2-1: destinatário/áudio validados (sem `.startsWith` em null/objeto).
        const v = new ValidationCollector('Parâmetros "number" e "audio" são obrigatórios.');
        const target = v.requireTarget('number', number, 'Parâmetro "number" é obrigatório e válido.');
        const audioSource = v.requireString('audio', audio, 'Parâmetro "audio" (URL ou base64) é obrigatório.');
        const delayMs = readSendDelay(v, delay ?? msgOpts?.delay ?? 0);
        if (v.hasErrors) return v.respond(res);

        const sock = createContext(whatsapp, req.params.instance).socket;
        const jid = await resolveJid(sock, target);

        const buffer = await readMediaBuffer(audioSource);
        const options = resolveQuotedOption(req.params.instance, jid, req.body);
        const result = await messaging.sendWhatsAppAudio(sock, jid, buffer, {
            options,
            typing: Math.min(delayMs, delayLimits('typing').max)
        });
        res.json(result);
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST /message/sendLocation/:instance
router.post('/message/sendLocation/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { number, latitude, longitude, name, address } = req.body || {};
        // P2-1: destinatário e coordenadas validados (sem `Number(null)` → 0).
        const v = new ValidationCollector('Parâmetros "number", "latitude" e "longitude" são obrigatórios.');
        const target = v.requireTarget('number', number, 'Parâmetro "number" é obrigatório e válido.');
        const lat = v.requireNumberInRange('latitude', latitude, { min: -90, max: 90, integer: false, message: '"latitude" deve ser numérico entre -90 e 90.' });
        const lng = v.requireNumberInRange('longitude', longitude, { min: -180, max: 180, integer: false, message: '"longitude" deve ser numérico entre -180 e 180.' });
        if (v.hasErrors) return v.respond(res);

        const sock = createContext(whatsapp, req.params.instance).socket;
        const jid = await resolveJid(sock, target);

        const result = await messaging.sendLocation(sock, jid, {
            latitude: lat,
            longitude: lng,
            name,
            address
        });
        res.json(result);
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST /message/sendContact/:instance
router.post('/message/sendContact/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { number, contact } = req.body || {};
        // P2-1: `contact.phoneNumber/wuid` normalizados antes de `.replace`.
        const v = new ValidationCollector('Parâmetros "number" e "contact" são obrigatórios.');
        const target = v.requireTarget('number', number, 'Parâmetro "number" é obrigatório e válido.');
        const contactsList = (Array.isArray(contact) ? contact : [contact]).filter(
            (c) => c && typeof c === 'object'
        );
        if (contactsList.length === 0) {
            v.details.push({ field: 'contact', message: 'Parâmetro "contact" (objeto ou array) é obrigatório.' });
        }
        if (v.hasErrors) return v.respond(res);

        const sock = createContext(whatsapp, req.params.instance).socket;
        const jid = await resolveJid(sock, target);

        const result = await messaging.sendContact(sock, jid, contactsList, { defaultDisplayName: 'Contato' });
        res.json(result);
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST /message/sendPoll/:instance
router.post('/message/sendPoll/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { number, name, values, selectableCount } = req.body || {};
        // P2-1: destinatário e opções (array misto) normalizados com segurança.
        const v = new ValidationCollector('Parâmetro "number" é obrigatório e válido.');
        const target = v.requireTarget('number', number, 'Parâmetro "number" é obrigatório e válido.');
        if (v.hasErrors) return v.respond(res);

        const sock = createContext(whatsapp, req.params.instance).socket;
        const jid = await resolveJid(sock, target);

        const pollOptions = Array.isArray(values)
            ? values.map((item) => toSafeString(item)).filter((item) => item !== null)
            : [];

        const result = await messaging.sendPoll(sock, jid, {
            name: name || 'Enquete',
            values: pollOptions,
            selectableCount
        });
        res.json(result);
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST /message/reaction/:instance
router.post('/message/reaction/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { reaction, key } = req.body || {};
        // P2-1: JID obtido de `key.remoteJid` ou `number` normalizado (sem null).
        // P3-1B (Q-5): JIDs `@lid` (e outros sufixos) são preservados em vez de
        // virarem `@s.whatsapp.net` — a reação é feita sobre mensagem existente.
        const v = new ValidationCollector('Informe "key" ou "number".');
        const keyJid = v.optionalString('remoteJid', key?.remoteJid);
        const hasJidSuffix = typeof req.body?.number === 'string' && hasJidSuffixFn(req.body.number);
        const jid = keyJid
            || (hasJidSuffix ? toSafeString(req.body.number) : formatJid(req.body?.number));
        if (!jid) {
            v.details.push({ field: 'number', message: 'Informe "key" ou "number".' });
            return v.respond(res);
        }
        const sock = createContext(whatsapp, req.params.instance).socket;

        const result = await messaging.sendReaction(sock, jid, { emoji: reaction, key });
        res.json(result);
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST /message/forwardMessage/:instance & /message/forwardMessages/:instance
const handleForward = async (req, res) => {
    try {
        const { number, message, messages } = req.body || {};
        // P2-1: destinatário validado antes de tocar no socket/store.
        const v = new ValidationCollector('Parâmetro "number" é obrigatório e válido.');
        const target = v.requireTarget('number', number, 'Parâmetro "number" é obrigatório e válido.');
        if (v.hasErrors) return v.respond(res);

        const instance = req.params.instance;
        const { socket: sock, store } = createContext(whatsapp, instance);
        const jid = await resolveJid(sock, target);

        const msgObj = message || (Array.isArray(messages) ? messages[0] : null);
        const messageId = msgObj?.key?.id;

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
router.post('/message/forwardMessage/:instance', validateInstanceParam, requireConnection, bulkLimiter, handleForward);
router.post('/message/forwardMessages/:instance', validateInstanceParam, requireConnection, bulkLimiter, handleForward);

// POST /message/sendButtons/:instance (Compatível com proteção de Pix e 2FA)
// P2-1: handler movido para `evolution/sendButtons.js` (mantém este arquivo ≤ 350 linhas).
// O contrato HTTP é idêntico; apenas `number` passa por normalização defensiva.
buttonsRouter.post('/message/sendButtons/:instance', validateInstanceParam, requireConnection, bulkLimiter, require('./sendButtons'));

module.exports = {
    router,
    buttonsRouter
};
