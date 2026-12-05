const express = require('express');
const router = express.Router();
const whatsapp = require('../whatsapp');
const { createRequireConnection, createValidateSessionParam } = require('../http/middlewares');

const validateSessionParam = createValidateSessionParam({ paramName: 'sessionId', entityLabel: 'Sessão' });
const requireConnection = createRequireConnection(
    { paramName: 'sessionId', entityLabel: 'Sessão' },
    { getSocket: whatsapp.getSocket, getStatus: whatsapp.getStatus }
);

// ==========================================
// GRUPOS
// ==========================================

router.get('/:sessionId/groups', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const sock = whatsapp.getSocket(req.params.sessionId);
        let groups = [];
        try {
            const participating = await sock.groupFetchAllParticipating();
            groups = Object.values(participating).map(g => ({
                id: g.id,
                name: g.subject || 'Sem Nome',
                subject: g.subject || 'Sem Nome',
                owner: g.owner || null,
                creation: g.creation || null,
                size: g.participants ? g.participants.length : 0,
                participants: g.participants || []
            }));
        } catch (_) {
            const store = whatsapp.getStore(req.params.sessionId);
            groups = Object.values(store.chats).filter(c => c.id && c.id.endsWith('@g.us')).map(c => ({
                id: c.id,
                name: c.name || 'Sem Nome',
                subject: c.name || 'Sem Nome',
                size: 0
            }));
        }
        res.json({ success: true, groups });
    } catch (error) {
        res.status(500).json({ error: 'Erro ao listar grupos.', detail: error.message });
    }
});

// Detalhes completos e metadados brutos do grupo
router.get('/:sessionId/groups/:groupJid', validateSessionParam, requireConnection, async (req, res) => {
    try {
        let { groupJid } = req.params;
        if (!groupJid.endsWith('@g.us')) groupJid += '@g.us';
        const sock = whatsapp.getSocket(req.params.sessionId);
        const metadata = await sock.groupMetadata(groupJid);
        
        let pictureUrl = null;
        try {
            pictureUrl = await sock.profilePictureUrl(groupJid, 'image');
        } catch (_) {}

        let inviteCode = null;
        try {
            inviteCode = await sock.groupInviteCode(groupJid);
        } catch (_) {}

        res.json({
            success: true,
            metadata,
            pictureUrl,
            inviteCode: inviteCode ? `https://chat.whatsapp.com/${inviteCode}` : null
        });
    } catch (error) {
        res.status(500).json({ error: 'Erro ao obter metadados do grupo.', detail: error.message });
    }
});

// Membros / Participantes de um grupo específico
router.get('/:sessionId/groups/:groupJid/participants', validateSessionParam, requireConnection, async (req, res) => {
    try {
        let { groupJid } = req.params;
        if (!groupJid.endsWith('@g.us')) groupJid += '@g.us';
        const sock = whatsapp.getSocket(req.params.sessionId);
        const metadata = await sock.groupMetadata(groupJid);
        const participants = await Promise.all(
            (metadata.participants || []).map((p) => whatsapp.resolveParticipantIdentity(req.params.sessionId, p))
        );
        res.json({ success: true, participants });
    } catch (error) {
        res.status(500).json({ error: 'Erro ao obter participantes do grupo.', detail: error.message });
    }
});

router.post('/:sessionId/groups/create', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { subject, participants } = req.body;
        if (!subject || !participants || !Array.isArray(participants)) {
            return res.status(400).json({ error: 'Faltando subject ou array de participants' });
        }
        
        const formattedParticipants = participants.map(p => p.includes('@s.whatsapp.net') ? p : `${p}@s.whatsapp.net`);
        const sock = whatsapp.getSocket(req.params.sessionId);
        const result = await sock.groupCreate(subject, formattedParticipants);
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ error: 'Falha ao criar grupo.' });
    }
});

// Adicionar / Remover / Alterar participante no grupo
router.post('/:sessionId/groups/:groupJid/participants', validateSessionParam, requireConnection, async (req, res) => {
    try {
        let { groupJid } = req.params;
        const { participants, action = 'add' } = req.body;
        if (!groupJid.endsWith('@g.us')) groupJid += '@g.us';
        if (!participants) return res.status(400).json({ error: 'Faltando participants' });

        const sock = whatsapp.getSocket(req.params.sessionId);
        const list = (Array.isArray(participants) ? participants : [participants]).map(p => {
            const clean = String(p).replace(/[^0-9]/g, '');
            return `${clean}@s.whatsapp.net`;
        });
        const result = await sock.groupParticipantsUpdate(groupJid, list, action);
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ error: 'Falha ao atualizar participantes do grupo.', detail: error.message });
    }
});

module.exports = router;
