const express = require('express');
const router = express.Router();
const { whatsapp, requireConnection, validateInstanceParam } = require('./shared');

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
        const list = await Promise.all(Object.values(groupsObj).map(async (g) => {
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
        console.error('Erro em fetchAllGroups:', e);
        res.status(500).json({ error: e.message });
    }
});

// GET /group/participants/:instance?groupJid=...
router.get('/group/participants/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { instance } = req.params;
        let groupJid = req.query.groupJid;
        if (!groupJid) {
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
        console.error('Erro em group/participants:', e);
        res.status(500).json({ error: e.message, participants: [] });
    }
});

// POST /group/updateParticipant/:instance (action: add, remove, promote, demote)
router.post('/group/updateParticipant/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { instance } = req.params;
        let { groupJid, action = 'add', participants } = req.body;
        if (!groupJid || !participants) {
            return res.status(400).json({ error: 'Faltando groupJid ou participants.' });
        }
        if (!groupJid.endsWith('@g.us')) {
            groupJid += '@g.us';
        }

        const sock = whatsapp.getSocket(instance);
        const formattedList = (Array.isArray(participants) ? participants : [participants]).map(p => {
            const clean = String(p).replace(/[^0-9]/g, '');
            return `${clean}@s.whatsapp.net`;
        });

        const result = await sock.groupParticipantsUpdate(groupJid, formattedList, action);
        res.json(result);
    } catch (e) {
        console.error('Erro em updateParticipant:', e);
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

module.exports = router;
