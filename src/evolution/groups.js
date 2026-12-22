const express = require('express');
const router = express.Router();
const { whatsapp, requireConnection, validateInstanceParam } = require('./shared');
const { ValidationCollector, sendInvalid } = require('../http/validation');
const { groupParticipantsMaxItems } = require('../http/validationLimits');
const { paginate } = require('../whatsapp/contactsBatch');
const { logger } = require('../utils/logger');

// ==========================================
// GRUPOS (Evolution Compat)
// ==========================================

// GET /group/fetchAllGroups/:instance?getParticipants=false
router.get('/group/fetchAllGroups/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { instance } = req.params;
        const sock = whatsapp.getSocket(instance);

        let groupsObj = {};
        try {
            groupsObj = await sock.groupFetchAllParticipating();
        } catch (fetchErr) {
            // Fallback para store se falhar chamada de rede
            const store = whatsapp.getStore(instance);
            const chatGroups = Object.values(store.chats || {}).filter(c => c.id && c.id.endsWith('@g.us'));
            for (const cg of chatGroups) {
                groupsObj[cg.id] = {
                    id: cg.id,
                    subject: cg.name || 'Sem Nome',
                    owner: null,
                    creation: null,
                    participants: []
                };
            }
        }

        const includeParticipants = req.query.getParticipants === 'true';
        // P3-2B: paginação opcional aplicada ANTES de resolver participantes
        // (evita trabalho desnecessário); sem `limit` → comportamento atual.
        const page = paginate(Object.values(groupsObj), { limit: req.query.limit, offset: req.query.offset });
        const list = await Promise.all(page.map(async (g) => {
            let participants;
            if (includeParticipants) {
                participants = await Promise.all(
                    (g.participants || []).map((p) => whatsapp.resolveParticipantIdentity(instance, p))
                );
            }
            return {
                id: g.id,
                subject: g.subject || 'Sem Nome',
                name: g.subject || 'Sem Nome',
                owner: g.owner || null,
                creation: g.creation || null,
                size: g.participants ? g.participants.length : (g.size || 0),
                participants
            };
        }));

        res.json(list);
    } catch (e) {
        logger.error('evolution.groups.fetch_failed', { instance: req.params.instance, error: e.message });
        res.status(500).json({ error: e.message });
    }
});

// GET /group/participants/:instance?groupJid=...
router.get('/group/participants/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { instance } = req.params;
        let groupJid = req.query.groupJid;
        if (typeof groupJid !== 'string' || groupJid.trim() === '') {
            return res.status(400).json({ error: 'Parâmetro groupJid é obrigatório.' });
        }
        if (!groupJid.endsWith('@g.us')) {
            groupJid += '@g.us';
        }

        const sock = whatsapp.getSocket(instance);
        const metadata = await sock.groupMetadata(groupJid);

        const participants = await Promise.all(
            (metadata.participants || []).map((p) => whatsapp.resolveParticipantIdentity(instance, p))
        );

        res.json({ participants });
    } catch (e) {
        logger.error('evolution.groups.participants_failed', { instance: req.params.instance, error: e.message });
        res.status(500).json({ error: e.message, participants: [] });
    }
});

// POST /group/updateParticipant/:instance (action: add, remove, promote, demote)
router.post('/group/updateParticipant/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { instance } = req.params;
        let { groupJid, action = 'add', participants } = req.body || {};
        // P2-1: `participants` aceita string única/array misto; itens inválidos
        // são descartados (nunca viram "null@s.whatsapp.net") e há teto de lote.
        groupJid = groupJid === null || groupJid === undefined ? '' : String(groupJid);
        const v = new ValidationCollector('Faltando groupJid ou participants.');
        if (!groupJid) {
            v.details.push({ field: 'groupJid', message: 'Faltando groupJid ou participants.' });
        }
        const formattedList = v.requireTargetList('participants', participants);
        const maxItems = groupParticipantsMaxItems();
        if (formattedList.length > maxItems) {
            return sendInvalid(
                res,
                `Lote de participants excede o limite de ${maxItems} itens.`,
                [{ field: 'participants', message: `no máximo ${maxItems} itens.` }],
                'BATCH_TOO_LARGE'
            );
        }
        if (v.hasErrors) return v.respond(res);

        if (!groupJid.endsWith('@g.us')) {
            groupJid += '@g.us';
        }

        const sock = whatsapp.getSocket(instance);
        const jids = formattedList.map((clean) => `${clean}@s.whatsapp.net`);

        const result = await sock.groupParticipantsUpdate(groupJid, jids, action);
        res.json(result);
    } catch (e) {
        logger.error('evolution.groups.update_participant_failed', { instance: req.params.instance, error: e.message });
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

module.exports = router;
