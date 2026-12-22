const express = require('express');
const router = express.Router();
const whatsapp = require('../whatsapp');
const { createRequireConnection, createValidateSessionParam } = require('../http/middlewares');
const { logger } = require('../utils/logger');

const validateSessionParam = createValidateSessionParam({ paramName: 'sessionId', entityLabel: 'Sessão' });
const requireConnection = createRequireConnection(
    { paramName: 'sessionId', entityLabel: 'Sessão' },
    { getSocket: whatsapp.getSocket, getStatus: whatsapp.getStatus }
);

// ============================================================
// Catálogo (WhatsApp Business) — catálogo, coleções e produtos
// ============================================================

// Resolve o JID alvo: usa o número informado ou o próprio número da sessão conectada
function resolveCatalogJid(sock, number) {
    if (number && String(number).trim() !== '') {
        return String(number).includes('@') ? String(number) : `${String(number).replace(/\D/g, '')}@s.whatsapp.net`;
    }
    return sock.user?.id;
}

router.post('/:sessionId/catalog', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { number, limit = 10 } = req.body || {};
        const sock = whatsapp.getSocket(req.params.sessionId);
        const jid = resolveCatalogJid(sock, number);
        const catalog = await sock.getCatalog({ jid, limit: Math.max(1, Number(limit) || 10) });
        res.json(catalog);
    } catch (error) {
        logger.error('catalog.fetch_failed', { sessionId: req.params.sessionId, error: error.message });
        res.status(500).json({ error: error.message || 'Falha ao consultar catálogo.' });
    }
});

router.post('/:sessionId/collections', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { number, limit = 20 } = req.body || {};
        const sock = whatsapp.getSocket(req.params.sessionId);
        // getCollections é aplicado pela própria biblioteca (máx. 20)
        const collections = await sock.getCollections(resolveCatalogJid(sock, number), Math.min(20, Math.max(1, Number(limit) || 20)));
        res.json(collections);
    } catch (error) {
        logger.error('catalog.collections_failed', { sessionId: req.params.sessionId, error: error.message });
        res.status(500).json({ error: error.message || 'Falha ao consultar coleções.' });
    }
});

router.post('/:sessionId/product-create', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { name, description, price, currency, originCountryCode, images = [], retailerId, url, isHidden } = req.body || {};
        if (!name || price === undefined || !currency) {
            return res.status(400).json({ error: 'name, price e currency são obrigatórios.' });
        }
        const sock = whatsapp.getSocket(req.params.sessionId);
        const product = await sock.productCreate({
            name,
            description,
            price: Number(price),
            currency,
            originCountryCode,
            images,
            retailerId,
            url,
            isHidden,
        });
        res.json(product);
    } catch (error) {
        logger.error('catalog.product_create_failed', { sessionId: req.params.sessionId, error: error.message });
        res.status(500).json({ error: error.message || 'Falha ao criar produto.' });
    }
});

router.post('/:sessionId/product-update', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { productId, product } = req.body || {};
        if (!productId || !product || typeof product !== 'object') {
            return res.status(400).json({ error: 'productId e product são obrigatórios.' });
        }
        const sock = whatsapp.getSocket(req.params.sessionId);
        const updated = await sock.productUpdate(String(productId), product);
        res.json(updated);
    } catch (error) {
        logger.error('catalog.product_update_failed', { sessionId: req.params.sessionId, error: error.message });
        res.status(500).json({ error: error.message || 'Falha ao atualizar produto.' });
    }
});

router.post('/:sessionId/product-delete', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { productId } = req.body || {};
        const productIds = Array.isArray(productId) ? productId.map(String) : (productId ? [String(productId)] : []);
        if (productIds.length === 0) {
            return res.status(400).json({ error: 'productId (string ou array) é obrigatório.' });
        }
        const sock = whatsapp.getSocket(req.params.sessionId);
        const result = await sock.productDelete(productIds);
        res.json(result);
    } catch (error) {
        logger.error('catalog.product_delete_failed', { sessionId: req.params.sessionId, error: error.message });
        res.status(500).json({ error: error.message || 'Falha ao excluir produto.' });
    }
});

module.exports = router;
