const express = require('express');
const router = express.Router();
const whatsapp = require('../whatsapp');
const { createRequireConnection, createValidateSessionParam } = require('../http/middlewares');
const { ValidationCollector, toPhoneJid, toSafeString } = require('../http/validation');
const { logger } = require('../utils/logger');

const validateSessionParam = createValidateSessionParam({ paramName: 'sessionId', entityLabel: 'Sessão' });
const requireConnection = createRequireConnection(
    { paramName: 'sessionId', entityLabel: 'Sessão' },
    { getSocket: whatsapp.getSocket, getStatus: whatsapp.getStatus }
);

// ==========================================
// 4. ROTAS DE LABELS (ETIQUETAS)
// ==========================================

// Lista todos os labels disponíveis no WhatsApp Business
router.get('/:sessionId/labels', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const store = whatsapp.getStore(req.params.sessionId);
        let labels = Object.values(store.labels || {});
        
        // Se ainda não tiver labels na RAM, força o Baileys a sincronizar os patches do appState
        if (labels.length === 0) {
            const sock = whatsapp.getSocket(req.params.sessionId);
            if (sock && typeof sock.resyncAppState === 'function') {
                try {
                    logger.info('labels.resync_start', { sessionId: req.params.sessionId });
                    await sock.resyncAppState(['regular_high', 'regular_low', 'regular', 'critical_unblock_low', 'critical_block'], false);
                    // Aguarda 1.5 segundo para processar as mutações que disparam labels.edit
                    await new Promise(resolve => setTimeout(resolve, 1500));
                    labels = Object.values(store.labels || {});
                } catch (syncErr) {
                    logger.error('labels.resync_failed', { sessionId: req.params.sessionId, error: syncErr.message });
                }
            }
        }
        
        res.json({ success: true, labels });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Cria uma nova etiqueta no WhatsApp Business
router.post('/:sessionId/labels/create', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { name, color = 0, id } = req.body;
        if (!name) {
            return res.status(400).json({ error: 'O nome da etiqueta é obrigatório.' });
        }

        const store = whatsapp.getStore(req.params.sessionId);
        const sock = whatsapp.getSocket(req.params.sessionId);

        // Se não informar ID, gera o próximo ID baseado nos existentes ou timestamp
        const existingIds = Object.keys(store.labels || {}).map(Number).filter(n => !isNaN(n));
        const nextId = id ? String(id) : String(existingIds.length > 0 ? Math.max(...existingIds) + 1 : Math.floor(Date.now() / 1000));

        await sock.addLabel('', {
            id: nextId,
            name: String(name),
            color: Number(color) || 0,
            deleted: false
        });

        res.json({ 
            success: true, 
            message: 'Etiqueta criada com sucesso!',
            label: { id: nextId, name, color: Number(color) || 0 }
        });
    } catch (error) {
        logger.error('labels.create_failed', { sessionId: req.params.sessionId, error: error.message });
        res.status(500).json({ error: error.message || 'Falha ao criar etiqueta.' });
    }
});

// Exclui uma etiqueta do WhatsApp Business pelo ID
router.delete('/:sessionId/labels/:labelId', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { labelId } = req.params;
        const sock = whatsapp.getSocket(req.params.sessionId);
        const store = whatsapp.getStore(req.params.sessionId);

        await sock.addLabel('', {
            id: String(labelId),
            deleted: true
        });

        // Remove do cache em memória e do disco se existir
        if (store && store.labels && store.labels[labelId]) {
            delete store.labels[labelId];
        }

        res.json({ 
            success: true, 
            message: `Etiqueta ${labelId} removida com sucesso!` 
        });
    } catch (error) {
        logger.error('labels.delete_failed', { sessionId: req.params.sessionId, labelId, error: error.message });
        res.status(500).json({ error: error.message || 'Falha ao remover etiqueta.' });
    }
});

router.post('/:sessionId/labels/chat/add', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { number, labelId } = req.body || {};
        // P2-1: destinatário e labelId normalizados (sem `.includes` em null/objeto).
        const v = new ValidationCollector('Parâmetros "number" e "labelId" são obrigatórios.');
        const jid = toPhoneJid(v.requireTarget('number', number, 'Parâmetros "number" e "labelId" são obrigatórios.'));
        const safeLabelId = toSafeString(labelId);
        if (!safeLabelId) v.details.push({ field: 'labelId', message: 'Parâmetro "labelId" é obrigatório.' });
        if (v.hasErrors) return v.respond(res);

        const sock = whatsapp.getSocket(req.params.sessionId);
        await sock.addChatLabel(jid, safeLabelId);
        res.json({ success: true });
    } catch (error) {
        logger.error('labels.chat_add_failed', { sessionId: req.params.sessionId, error: error.message });
        res.status(500).json({ error: error.message || 'Falha ao adicionar etiqueta ao chat.' });
    }
});

router.post('/:sessionId/labels/chat/remove', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { number, labelId } = req.body || {};
        // P2-1: destinatário e labelId normalizados (sem `.includes` em null/objeto).
        const v = new ValidationCollector('Parâmetros "number" e "labelId" são obrigatórios.');
        const jid = toPhoneJid(v.requireTarget('number', number, 'Parâmetros "number" e "labelId" são obrigatórios.'));
        const safeLabelId = toSafeString(labelId);
        if (!safeLabelId) v.details.push({ field: 'labelId', message: 'Parâmetro "labelId" é obrigatório.' });
        if (v.hasErrors) return v.respond(res);

        const sock = whatsapp.getSocket(req.params.sessionId);
        await sock.removeChatLabel(jid, safeLabelId);
        res.json({ success: true });
    } catch (error) {
        logger.error('labels.chat_remove_failed', { sessionId: req.params.sessionId, error: error.message });
        res.status(500).json({ error: error.message || 'Falha ao remover etiqueta.' });
    }
});

router.post('/:sessionId/labels/message/add', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { number, messageId, labelId } = req.body || {};
        // P2-1: destinatário/messageId/labelId normalizados antes de chamar o socket.
        const v = new ValidationCollector('Parâmetros "number", "messageId" e "labelId" são obrigatórios.');
        const jid = toPhoneJid(v.requireTarget('number', number, 'Parâmetros "number", "messageId" e "labelId" são obrigatórios.'));
        const safeMessageId = toSafeString(messageId);
        if (!safeMessageId) v.details.push({ field: 'messageId', message: 'Parâmetro "messageId" é obrigatório.' });
        const safeLabelId = toSafeString(labelId);
        if (!safeLabelId) v.details.push({ field: 'labelId', message: 'Parâmetro "labelId" é obrigatório.' });
        if (v.hasErrors) return v.respond(res);

        const sock = whatsapp.getSocket(req.params.sessionId);
        await sock.addMessageLabel(jid, safeMessageId, safeLabelId);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: 'Falha ao adicionar etiqueta na mensagem.' });
    }
});

router.post('/:sessionId/labels/message/remove', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { number, messageId, labelId } = req.body || {};
        // P2-1: destinatário/messageId/labelId normalizados antes de chamar o socket.
        const v = new ValidationCollector('Parâmetros "number", "messageId" e "labelId" são obrigatórios.');
        const jid = toPhoneJid(v.requireTarget('number', number, 'Parâmetros "number", "messageId" e "labelId" são obrigatórios.'));
        const safeMessageId = toSafeString(messageId);
        if (!safeMessageId) v.details.push({ field: 'messageId', message: 'Parâmetro "messageId" é obrigatório.' });
        const safeLabelId = toSafeString(labelId);
        if (!safeLabelId) v.details.push({ field: 'labelId', message: 'Parâmetro "labelId" é obrigatório.' });
        if (v.hasErrors) return v.respond(res);

        const sock = whatsapp.getSocket(req.params.sessionId);
        await sock.removeMessageLabel(jid, safeMessageId, safeLabelId);
        res.json({ success: true });
    } catch (error) {
        logger.error('labels.message_remove_failed', { sessionId: req.params.sessionId, error: error.message });
        res.status(500).json({ error: error.message || 'Falha ao remover etiqueta.' });
    }
});

module.exports = router;
