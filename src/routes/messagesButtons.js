const express = require('express');
const whatsapp = require('../whatsapp');
const { createRequireConnection, createValidateSessionParam } = require('../http/middlewares');
const { resolveJid } = require('../http/jid');
const { sendFallbackTextAndCodes, formatInteractiveButtons, buildInteractiveMessageContent, generateInteractiveMessage } = require('../http/buttons');
const { ValidationCollector, toSafeString } = require('../http/validation');
const { logger } = require('../utils/logger');

const validateSessionParam = createValidateSessionParam({ paramName: 'sessionId', entityLabel: 'Sessão' });
const requireConnection = createRequireConnection(
    { paramName: 'sessionId', entityLabel: 'Sessão' },
    { getSocket: whatsapp.getSocket, getStatus: whatsapp.getStatus }
);

// ==========================================
// MENSAGENS COM BOTÕES INTERATIVOS (PIX / 2FA)
// ==========================================

const buttonsRouter = express.Router();

// Envia mensagem com botões interativos + Camada de Proteção Anti-Bloqueio (Pix / 2FA)
async function handleSendButtons(req, res) {
    try {
        const sessionId = req.params.sessionId;
        const { number, title, body, footer, buttons, protectionMode, fallbackTimeoutMs } = req.body || {};
        // P2-1: destinatário validado (sem TypeError em null/objeto).
        const v = new ValidationCollector('Faltando "number" ou "body" (texto principal).');
        const target = v.requireTarget('number', number, 'Faltando "number" ou "body" (texto principal).');
        if (!toSafeString(body)) {
            v.details.push({ field: 'body', message: 'Faltando "number" ou "body" (texto principal).' });
        }
        if (v.hasErrors) return v.respond(res);

        const sock = whatsapp.getSocket(sessionId);
        let jid;
        try {
            jid = await resolveJid(sock, target);
        } catch (e) {
            return res.status(422).json({ success: false, error: e.message });
        }

        const sessionBtnConfig = whatsapp.getButtonSettings(sessionId);
        const activeMode = protectionMode || sessionBtnConfig.mode || 'smart_fallback';
        const activeTimeout = Number(fallbackTimeoutMs) || sessionBtnConfig.fallbackTimeoutMs || 12000;

        const inputButtons = Array.isArray(buttons) && buttons.length > 0
            ? buttons
            : [
                { type: 'quick_reply', text: 'Sim ✅', id: 'btn_sim' },
                { type: 'quick_reply', text: 'Não ❌', id: 'btn_nao' }
            ];

        // MODO 1: Kill-Switch ativo (text_only) -> Nem tenta enviar botão interativo, envia direto em texto + código isolado
        if (activeMode === 'text_only') {
            const fallbackIds = await sendFallbackTextAndCodes(sock, jid, {
                title,
                body,
                footer,
                buttons: inputButtons,
                sendMainText: true
            });

            return res.json({
                success: true,
                modeUsed: 'text_only',
                messageId: fallbackIds[0] || null,
                fallbackMessageIds: fallbackIds,
                resolvedJid: jid
            });
        }

        // Formata os botões interativos (formato oficial moderno do WhatsApp)
        const formattedButtons = formatInteractiveButtons(inputButtons);

        const messageContent = buildInteractiveMessageContent({ title, body, footer, formattedButtons });

        const msg = generateInteractiveMessage(jid, messageContent, sock.user.id);

        await sock.relayMessage(
            jid,
            msg.message,
            {
                messageId: msg.key.id,
                additionalNodes: [
                    {
                        tag: 'biz',
                        attrs: {},
                        content: [
                            {
                                tag: 'interactive',
                                attrs: { type: 'native_flow', v: '1' },
                                content: [
                                    {
                                        tag: 'native_flow',
                                        attrs: { v: '9', name: 'mixed' }
                                    }
                                ]
                            }
                        ]
                    }
                ]
            }
        );

        // MODO 2: Dupla Garantia (dual) -> Envia o botão interativo e logo em seguida manda o código puro separado
        if (activeMode === 'dual') {
            setTimeout(async () => {
                try {
                    await sendFallbackTextAndCodes(sock, jid, {
                        title,
                        body,
                        footer,
                        buttons: inputButtons,
                        sendMainText: false // O texto já foi no botão, envia apenas o código puro isolado
                    });
                } catch (err) {
                    logger.error('buttons.dual_send_failed', { sessionId, error: err.message });
                }
            }, 600);
        }

        // MODO 3: Fallback Inteligente (smart_fallback) -> Monitora se o 2º check chega no tempo limite
        if (activeMode === 'smart_fallback') {
            whatsapp.waitForDeliveryAck(sessionId, msg.key.id, activeTimeout).then(async (delivered) => {
                if (!delivered) {
                    logger.warn('buttons.delivery_unconfirmed', {
                        sessionId,
                        messageId: msg.key.id,
                        timeoutMs: activeTimeout
                    });
                    try {
                        await sendFallbackTextAndCodes(sock, jid, {
                            title,
                            body,
                            footer,
                            buttons: inputButtons,
                            sendMainText: true
                        });
                    } catch (err) {
                        logger.error('buttons.fallback_failed', { sessionId, error: err.message });
                    }
                } else {
                    logger.debug('buttons.delivery_confirmed', { sessionId, messageId: msg.key.id });
                }
            }).catch((err) => {
                logger.error('buttons.ack_wait_failed', { sessionId, error: err.message });
            });
        }

        res.json({
            success: true,
            modeUsed: activeMode,
            fallbackTimeoutMs: activeMode === 'smart_fallback' ? activeTimeout : null,
            messageId: msg.key.id,
            resolvedJid: jid,
            buttonsCount: formattedButtons.length
        });
    } catch (error) {
        logger.error('buttons.send_failed', { error: error.message });
        res.status(500).json({ error: 'Falha ao enviar botões.', detail: error.message });
    }
}

buttonsRouter.post('/:sessionId/messages/buttons', validateSessionParam, requireConnection, handleSendButtons);

// Rota dedicada e simplificada para Pix Copia e Cola e códigos 2FA
buttonsRouter.post('/:sessionId/messages/copy', validateSessionParam, requireConnection, async (req, res) => {
    const { number, title, body, footer, buttonText, code, protectionMode, fallbackTimeoutMs } = req.body || {};
    req.body = {
        number,
        title: title || '',
        body: body || 'Utilize o botão abaixo para copiar o código:',
        footer: footer || '',
        protectionMode,
        fallbackTimeoutMs,
        buttons: [
            {
                type: 'copy',
                text: buttonText || 'Copiar Código',
                code: code
            }
        ]
    };
    return handleSendButtons(req, res);
});

// ==========================================

module.exports = buttonsRouter;
