const express = require('express');
const whatsapp = require('../whatsapp');
const { createRequireConnection, createValidateSessionParam } = require('../http/middlewares');
const { ValidationCollector, toPhoneJid } = require('../http/validation');
const { delayLimits } = require('../http/validationLimits');
const { createContext } = require('../services/context');
const { logger } = require('../utils/logger');
const presence = require('../services/presence');

// ==========================================
// PRESENÇA (`POST /:sessionId/presence`)
// ==========================================

// Movido de `routes/messages.js` na P2-1 (limite de 350 linhas). Comportamento
// e contrato preservados: mesmas respostas, `resolvedJid` não é retornado e o
// modo assíncrono continua usando `setTimeout` com `durationMs`.
const validateSessionParam = createValidateSessionParam({ paramName: 'sessionId', entityLabel: 'Sessão' });
const requireConnection = createRequireConnection(
    { paramName: 'sessionId', entityLabel: 'Sessão' },
    { getSocket: whatsapp.getSocket, getStatus: whatsapp.getStatus }
);

const presenceRouter = express.Router();

presenceRouter.post('/:sessionId/presence', validateSessionParam, requireConnection, async (req, res) => {
    const startTime = Date.now();
    try {
        const { number, action = 'composing', duration, wait = false } = req.body || {};
        // P2-1: número/duration normalizados com segurança (sem TypeError em null/objeto).
        const v = new ValidationCollector('Parâmetros "number" e "duration" são obrigatórios.');
        const target = v.requireTarget('number', number, 'Parâmetro "number" é obrigatório e deve conter somente números ou um JID válido.');
        const limits = delayLimits('presence');
        let parsedDuration = null;
        if (duration !== undefined && duration !== null && duration !== '') {
            parsedDuration = v.requireNumberInRange('duration', duration, {
                min: limits.min,
                max: limits.max,
                message: `"duration" deve ser inteiro entre ${limits.min} e ${limits.max} ms.`
            });
        }
        if (v.hasErrors) return v.respond(res);

        const jid = toPhoneJid(target);
        const sock = createContext(whatsapp, req.params.sessionId).socket;
        
        logger.info('presence.update_start', {
            sessionId: req.params.sessionId,
            jid,
            action,
            requestedDurationMs: parsedDuration,
            wait: Boolean(wait)
        });

        await presence.sendPresence(sock, jid, action);
        logger.info('presence.update_sent', { sessionId: req.params.sessionId, action });

        if (parsedDuration && parsedDuration > 0) {
            if (wait) {
                // Se wait=true, a requisição aguarda o tempo todo antes de responder
                await presence.pauseWithDelay(sock, jid, parsedDuration);
                const elapsed = Date.now() - startTime;
                logger.info('presence.update_done', { sessionId: req.params.sessionId, action, elapsedMs: elapsed });
                return res.json({ success: true, action, durationMs: parsedDuration, elapsedMs: elapsed });
            } else {
                // Assíncrono: agenda o "paused" em background (sem bloquear a resposta).
                presence.schedulePause(sock, jid, parsedDuration, {
                    onError: (err) => logger.error('presence.pause_failed', {
                        sessionId: req.params.sessionId,
                        error: err.message
                    })
                });
                const elapsed = Date.now() - startTime;
                logger.info('presence.update_done', { sessionId: req.params.sessionId, action, elapsedMs: elapsed });
            }
        } else {
            logger.info('presence.update_done', { sessionId: req.params.sessionId, action });
        }

        res.json({ success: true, action, durationMs: parsedDuration });
    } catch (error) {
        logger.error('presence.update_failed', { sessionId: req.params.sessionId, error: error.message });
        res.status(500).json({ error: error.message || 'Falha ao atualizar presença.' });
    }
});

module.exports = presenceRouter;
