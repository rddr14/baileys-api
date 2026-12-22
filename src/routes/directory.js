const express = require('express');
const router = express.Router();
const whatsapp = require('../whatsapp');
const { sendInvalid } = require('../http/validation');
const { directorySyncMaxItems } = require('../http/validationLimits');
const { syncLimiter } = require('../http/rateLimit');

// ==========================================
// 1. GERENCIAMENTO DE SESSÕES E DIRETÓRIO GLOBAL
// ==========================================

router.post('/directory/sync-crm', syncLimiter, (req, res) => {
    try {
        const maxItems = directorySyncMaxItems();
        const body = req.body || {};
        const records = Array.isArray(body.records) ? body.records : [];

        // P2-1: teto de lote configurável (DIRECTORY_SYNC_MAX_ITEMS, default 5000).
        if (records.length > maxItems) {
            return sendInvalid(
                res,
                `Lote excede o limite de ${maxItems} itens por requisição.`,
                [{ field: 'records', message: `no máximo ${maxItems} itens por requisição.` }],
                'BATCH_TOO_LARGE'
            );
        }

        const synced = whatsapp.globalDirectory.bulkSyncCrm(records);
        res.json({
            success: true,
            synced,
            stats: whatsapp.globalDirectory.getStats()
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

router.get('/directory/stats', (req, res) => {
    try {
        res.json({
            success: true,
            stats: whatsapp.globalDirectory.getStats()
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

router.get('/directory/resolve/:query', (req, res) => {
    try {
        // Fase 5: mesma prioridade única de nomes (aceita ?sessionId= opcional).
        const sessionId = typeof req.query.sessionId === 'string' && req.query.sessionId.trim()
            ? req.query.sessionId.trim()
            : null;
        const identity = whatsapp.globalDirectory.searchIdentityForSession(req.params.query, { sessionId });
        res.json({ success: true, identity });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

module.exports = router;
