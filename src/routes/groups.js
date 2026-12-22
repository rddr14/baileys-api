const express = require('express');
const router = express.Router();
const whatsapp = require('../whatsapp');
const { createRequireConnection, createValidateSessionParam } = require('../http/middlewares');
const { ValidationCollector, sendInvalid } = require('../http/validation');
const { groupParticipantsMaxItems } = require('../http/validationLimits');
const { paginate } = require('../whatsapp/contactsBatch');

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
        // P3-2B: paginação opcional (sem `limit` → lista completa).
        res.json({ success: true, groups: paginate(groups, { limit: req.query.limit, offset: req.query.offset }) });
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
        const { subject, participants } = req.body || {};
        // P2-1: `participants` normalizado (array misto) e limitado por lote.
        const v = new ValidationCollector('Faltando subject ou array de participants');
        const safeSubject = v.requireString('subject', subject, 'Faltando subject ou array de participants');
        const participantList = Array.isArray(participants)
            ? v.requireTargetList('participants', participants, { message: 'Faltando subject ou array de participants' })
            : [];
        if (!Array.isArray(participants)) {
            v.details.push({ field: 'participants', message: 'Faltando subject ou array de participants' });
        }
        const maxItems = groupParticipantsMaxItems();
        if (participantList.length > maxItems) {
            return sendInvalid(
                res,
                `Lista de participants excede o limite de ${maxItems} itens.`,
                [{ field: 'participants', message: `no máximo ${maxItems} itens.` }],
                'BATCH_TOO_LARGE'
            );
        }
        if (v.hasErrors) return v.respond(res);

        const formattedParticipants = participantList.map(p => `${p}@s.whatsapp.net`);
        const sock = whatsapp.getSocket(req.params.sessionId);
        const result = await sock.groupCreate(safeSubject, formattedParticipants);
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ error: 'Falha ao criar grupo.' });
    }
});

// Adicionar / Remover / Alterar participante no grupo
router.post('/:sessionId/groups/:groupJid/participants', validateSessionParam, requireConnection, async (req, res) => {
    try {
        let { groupJid } = req.params;
        const { participants, action = 'add' } = req.body || {};
        // P2-1: `participants` aceita string/array misto; itens inválidos são
        // descartados, e um teto de lote evita payloads abusivos.
        if (!groupJid.endsWith('@g.us')) groupJid += '@g.us';
        if (participants === undefined || participants === null) return res.status(400).json({ error: 'Faltando participants' });

        const v = new ValidationCollector('Faltando participants');
        const list = v.requireTargetList('participants', participants);
        const maxItems = groupParticipantsMaxItems();
        if (list.length > maxItems) {
            return sendInvalid(
                res,
                `Lista de participants excede o limite de ${maxItems} itens.`,
                [{ field: 'participants', message: `no máximo ${maxItems} itens.` }],
                'BATCH_TOO_LARGE'
            );
        }
        if (v.hasErrors) return v.respond(res);

        const sock = whatsapp.getSocket(req.params.sessionId);
        const jids = list.map((clean) => `${clean}@s.whatsapp.net`);
        const result = await sock.groupParticipantsUpdate(groupJid, jids, action);
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ error: 'Falha ao atualizar participantes do grupo.', detail: error.message });
    }
});

module.exports = router;
