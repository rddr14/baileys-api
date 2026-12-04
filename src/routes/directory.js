const express = require('express');
const router = express.Router();
const whatsapp = require('../whatsapp');

// ==========================================
// 1. GERENCIAMENTO DE SESSÕES E DIRETÓRIO GLOBAL
// ==========================================

router.post('/directory/sync-crm', (req, res) => {
    try {
        const records = Array.isArray(req.body?.records) ? req.body.records : [];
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
        const identity = whatsapp.globalDirectory.resolveIdentity(req.params.query);
        res.json({ success: true, identity });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

module.exports = router;
