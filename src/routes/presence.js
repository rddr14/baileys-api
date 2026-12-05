const express = require('express');
const whatsapp = require('../whatsapp');
const { createRequireConnection, createValidateSessionParam } = require('../http/middlewares');
const { ValidationCollector, toPhoneJid } = require('../http/validation');
const { delayLimits } = require('../http/validationLimits');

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
        const sock = whatsapp.getSocket(req.params.sessionId);
        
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

module.exports = presenceRouter;
