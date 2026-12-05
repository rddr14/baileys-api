'use strict';

/**
 * Handler `POST /message/sendButtons/:instance` (compatibilidade Evolution).
 *
 * Extraído de `evolution/messages.js` na P2-1 para manter o agregador dentro do
 * limite de 350 linhas. Contrato HTTP e fluxo de proteção (text_only/dual/
 * smart_fallback) são idênticos; apenas `number` passa por normalização
 * defensiva antes de virar JID.
 */

const { ValidationCollector } = require('../http/validation');
const { whatsapp, resolveJid } = require('./shared');

module.exports = async function handleSendButtonsEvolution(req, res) {
    try {
        const { formatInteractiveButtons, buildInteractiveMessageContent, generateInteractiveMessage } = require('../http/buttons');
        const { instance } = req.params;
        const { number, title, description, body, footer, buttons, protectionMode, fallbackTimeoutMs } = req.body || {};
        // P2-1: destinatário validado (sem TypeError em null/objeto).
        const v = new ValidationCollector('Parâmetro "number" é obrigatório e válido.');
        const target = v.requireTarget('number', number, 'Parâmetro "number" é obrigatório e válido.');
        if (v.hasErrors) return v.respond(res);

        const sock = whatsapp.getSocket(instance);
        const jid = await resolveJid(sock, target);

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
};
