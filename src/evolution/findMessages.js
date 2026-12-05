'use strict';

/**
 * Handler `POST /chat/findMessages/:instance` (compatibilidade Evolution).
 *
 * Extraído de `evolution/chats.js` na P2-1 para manter o agregador dentro do
 * limite de 350 linhas. Contrato HTTP idêntico.
 */

const { whatsapp } = require('./shared');

module.exports = function handleFindMessages(req, res) {
    try {
        const { instance } = req.params;
        const { where, options } = req.body || {};

        const remoteJid = where?.key?.remoteJid || where?.key?.remoteJidAlt || null;
        const limit = Number(options?.offset) || 20;

        let messagesList = whatsapp.findChatMessagesByPhone(instance, remoteJid);

        // Ordena por timestamp descendente
        messagesList.sort((a, b) => (Number(b.messageTimestamp || 0)) - (Number(a.messageTimestamp || 0)));

        const records = messagesList.slice(0, limit);
        res.json({
            messages: {
                records: records
            }
        });
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
};
