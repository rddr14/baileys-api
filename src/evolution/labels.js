const express = require('express');
const router = express.Router();
const { whatsapp, requireConnection, resolveJid, validateInstanceParam } = require('./shared');
const { ValidationCollector, toSafeString } = require('../http/validation');

// ==========================================
// LABELS / ETIQUETAS (Evolution Compat)
// ==========================================

// GET /label/findLabels/:instance
router.get('/label/findLabels/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { instance } = req.params;
        const store = whatsapp.getStore(instance);
        let labels = Object.values(store.labels || {});

        if (labels.length === 0) {
            const sock = whatsapp.getSocket(instance);
            if (sock && typeof sock.resyncAppState === 'function') {
                try {
                    await sock.resyncAppState(['regular_high', 'regular_low', 'regular', 'critical_unblock_low', 'critical_block'], false);
                    await new Promise(resolve => setTimeout(resolve, 1500));
                    labels = Object.values(store.labels || {});
                } catch (_) { }
            }
        }

        res.json(labels);
    } catch (e) {
        res.status(500).json([]);
    }
});

// POST /label/handleLabel/:instance (action: add | remove)
router.post('/label/handleLabel/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { instance } = req.params;
        const { number, labelId, action = 'add' } = req.body || {};
        // P2-1: destinatário validado; `labelId` normalizado antes de virar string.
        const v = new ValidationCollector('Parâmetros "number" e "labelId" são obrigatórios.');
        const target = v.requireTarget('number', number, 'Parâmetro "number" é obrigatório e válido.');
        const safeLabelId = toSafeString(labelId);
        if (!safeLabelId) {
            v.details.push({ field: 'labelId', message: 'Parâmetro "labelId" é obrigatório.' });
        }
        if (v.hasErrors) return v.respond(res);

        const sock = whatsapp.getSocket(instance);
        const jid = await resolveJid(sock, target);

        if (action === 'remove') {
            await sock.removeChatLabel(jid, safeLabelId);
        } else {
            await sock.addChatLabel(jid, safeLabelId);
        }

        res.json({ status: 'SUCCESS' });
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

module.exports = router;
