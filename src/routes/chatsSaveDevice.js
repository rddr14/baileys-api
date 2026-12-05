'use strict';

/**
 * Handler `POST /:sessionId/contacts/save-device` (rota nativa).
 *
 * Extraído de `routes/chats.js` na P2-1 para manter o agregador dentro do limite
 * de 350 linhas. Contrato HTTP idêntico; `phone`/`name` passam por normalização
 * defensiva (objeto/array/null → 400 em vez de erro 500).
 */

const whatsapp = require('../whatsapp');
const { toSafeString } = require('../http/validation');

module.exports = async function handleSaveDevice(req, res) {
    try {
        const { phone, name } = req.body || {};
        // P2-1: `phone`/`name` normalizados (não aceita objeto/array).
        const targetPhone = toSafeString(phone);
        const safeName = toSafeString(name);
        if (!targetPhone || !safeName) {
            return res.status(400).json({ success: false, error: 'Parâmetros "phone" e "name" são obrigatórios.' });
        }
        const result = await whatsapp.saveContactToWhatsApp(req.params.sessionId, { phone: targetPhone, name: safeName });
        res.json(result);
    } catch (error) {
        res.status(500).json({ success: false, error: 'Falha ao salvar contato no aparelho.', detail: error.message });
    }
};
