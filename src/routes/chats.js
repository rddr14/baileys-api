const express = require('express');
const router = express.Router();
const whatsapp = require('../whatsapp');
const { createRequireConnection, createValidateSessionParam } = require('../http/middlewares');
const { resolveJid, matchPhone } = require('../http/jid');
const { extractLastMessagePreview, normalizeMessageTimestamp } = require('../http/messagePreview');
const { buildContactResolver } = require('../whatsapp/contactsBatch');
const { ValidationCollector, toSafeString } = require('../http/validation');
const { cachedOnWhatsApp } = require('../utils/onWhatsAppCache');

const validateSessionParam = createValidateSessionParam({ paramName: 'sessionId', entityLabel: 'Sessão' });
const requireConnection = createRequireConnection(
    { paramName: 'sessionId', entityLabel: 'Sessão' },
    { getSocket: whatsapp.getSocket, getStatus: whatsapp.getStatus }
);

// Verifica se um número existe no WhatsApp e retorna o JID correto
router.get('/:sessionId/check-number', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { number } = req.query;
        if (typeof number !== 'string' || number.trim() === '') return res.status(400).json({ error: 'Passe o parâmetro ?number=551199...' });
        
        const sock = whatsapp.getSocket(req.params.sessionId);
        const cleanNumber = number.replace(/@.*/g, '').replace(/[^0-9]/g, '');
        if (!cleanNumber) return res.status(400).json({ error: 'Passe o parâmetro ?number=551199...' });
        const [result] = await cachedOnWhatsApp(sock, cleanNumber);
        
        if (!result || !result.exists) {
            return res.json({ success: true, exists: false, number: cleanNumber, jid: null });
        }
        
        res.json({ success: true, exists: true, number: cleanNumber, jid: result.jid });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Perfil e foto de perfil por número (compatibilidade BaileysApiService e WppConnect)
router.get('/:sessionId/profile/:phone', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { phone } = req.params;
        const sock = whatsapp.getSocket(req.params.sessionId);
        const store = whatsapp.getStore(req.params.sessionId);
        const cleanNumber = phone.replace(/@.*/g, '').replace(/[^0-9]/g, '');
        const [check] = await cachedOnWhatsApp(sock, cleanNumber);

        if (!check || !check.exists) {
            return res.json({ exists: false, jid: null, profilePicUrl: null, name: null, status: null });
        }

        const jid = check.jid;
        if (check.lid) {
            whatsapp.globalDirectory.recordLidMapping(check.lid, jid);
        }

        let profilePicUrl = null;
        try {
            profilePicUrl = await sock.profilePictureUrl(jid, 'image');
        } catch (_) {}

        let name = null;
        const contact = store?.contacts?.[jid] || store?.contacts?.[cleanNumber];
        if (contact && (contact.name || contact.notify || contact.verifiedName)) {
            name = contact.name || contact.notify || contact.verifiedName;
        }
        if (!name && store?.chats?.[jid]) {
            name = store.chats[jid].name || store.chats[jid].pushName;
        }

        let pushName = contact?.notify || null;
        if (!pushName && store?.messages?.[jid]) {
            const msgs = store.messages[jid];
            for (let i = msgs.length - 1; i >= 0; i--) {
                if (!msgs[i].key?.fromMe && msgs[i].pushName) {
                    pushName = msgs[i].pushName;
                    break;
                }
            }
        }
        if (!pushName && store?.chats?.[jid]) {
            pushName = store.chats[jid].pushName || null;
        }
        if (!pushName) {
            pushName = whatsapp.findGlobalPushName(jid) || null;
        }

        let userStatus = null;
        try {
            const statusObj = await sock.fetchStatus(jid);
            const firstStatus = Array.isArray(statusObj) ? statusObj[0] : statusObj;
            if (firstStatus?.status) {
                userStatus = typeof firstStatus.status === 'object'
                    ? (firstStatus.status.status ?? null)
                    : firstStatus.status;
            }
        } catch (_) {}

        const dir = whatsapp.globalDirectory.resolveIdentity(jid)
            || whatsapp.globalDirectory.resolveIdentity(cleanNumber);

        res.json({
            exists: true,
            jid: jid,
            number: cleanNumber,
            name: name || dir?.name || pushName || null,
            pushName: pushName || dir?.pushName || name || null,
            pushname: pushName || dir?.pushName || name || null,
            crmName: dir?.crmName || null,
            crmContext: dir?.crmContext || null,
            verifiedName: contact?.verifiedName || dir?.verifiedName || null,
            status: userStatus || null,
            profilePicUrl,
            lid: check.lid || contact?.lid || dir?.lid || null,
            isBusiness: Boolean(dir?.isBusiness)
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ==========================================
// 3. CONSULTAS DE LISTAS
// ==========================================

const listRouter = express.Router();

listRouter.get('/:sessionId/chats', validateSessionParam, requireConnection, (req, res) => {
    const store = whatsapp.getStore(req.params.sessionId);
    const chats = Object.values(store.chats || {}).map((chat) => {
        const jid = chat.id;
        const msgs = store.messages?.[jid] || [];
        const lastMsg = msgs.length > 0 ? msgs[msgs.length - 1] : null;
        const contact = store.contacts?.[jid] || null;
        const lastMessageText = extractLastMessagePreview(lastMsg);
        const ts = normalizeMessageTimestamp(
            lastMsg?.messageTimestamp || chat.conversationTimestamp,
            0
        );
        const pushname = chat.name
            || chat.pushName
            || contact?.name
            || contact?.notify
            || (!lastMsg?.key?.fromMe ? lastMsg?.pushName : null)
            || null;

        return {
            ...chat,
            last_message: lastMessageText,
            timestamp: ts,
            from_me: Boolean(lastMsg?.key?.fromMe),
            pushname
        };
    });
    res.json({ success: true, chats });
});

listRouter.post('/:sessionId/chats/mark-unread', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { number, chat } = req.body || {};
        const target = toSafeString(chat) || toSafeString(number);
        if (!target) return res.status(400).json({ error: 'Faltando "number" ou "chat".' });
        const sock = whatsapp.getSocket(req.params.sessionId);
        let jid;
        try {
            jid = await resolveJid(sock, target);
        } catch (_) {
            const clean = String(target).replace(/@.*/g, '').replace(/[^0-9]/g, '');
            jid = String(target).includes('@') ? String(target) : `${clean}@s.whatsapp.net`;
        }
        await sock.chatModify({ markRead: false }, jid);
        res.json({ success: true, jid });
    } catch (error) {
        res.status(500).json({ error: 'Falha ao marcar chat como não lido.', detail: error.message });
    }
});

listRouter.post('/:sessionId/chats/fetch-history', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const { jid, count } = req.body || {};
        // P2-1: `jid` precisa ser string/JID (não objeto/array).
        const targetJid = toSafeString(jid);
        if (!targetJid) return res.status(400).json({ success: false, error: 'Parâmetro "jid" é obrigatório.' });
        const result = await whatsapp.fetchChatHistory(req.params.sessionId, { jid: targetJid, count });
        res.json(result);
    } catch (error) {
        res.status(500).json({ success: false, error: 'Falha ao solicitar histórico sob demanda.', detail: error.message });
    }
});

listRouter.get('/:sessionId/contacts', validateSessionParam, requireConnection, (req, res) => {
    try {
        const store = whatsapp.getStore(req.params.sessionId);
        const search = (toSafeString(req.query.search) || toSafeString(req.query.query) || '').trim().toLowerCase();
        const number = (toSafeString(req.query.number) || '').replace(/[^0-9]/g, '');
        const name = (toSafeString(req.query.name) || '').trim().toLowerCase();

        const lidInfo = new Map();
        for (const c of Object.values(store.contacts || {})) {
            if (c?.id && c.id.endsWith('@lid')) {
                lidInfo.set(c.id, c);
            }
        }

        // P1-3: resolve identidades em LOTE (1 consulta por bloco no diretório
        // global) + índice em memória de pushName — sem N+1/O(n²) por contato.
        const contactList = Object.values(store.contacts || {});
        const chatList = Object.values(store.chats || {});
        const resolver = buildContactResolver([
            ...contactList
                .filter((c) => c?.id && !c.id.endsWith('@g.us') && !c.id.endsWith('@lid'))
                .map((c) => c.id),
            ...chatList
                .filter((c) => c?.id && !c.id.endsWith('@g.us') && !c.id.endsWith('@lid'))
                .map((c) => c.id)
        ]);

        const uniqueContactsMap = new Map();
        for (const c of contactList) {
            if (c?.id && !c.id.endsWith('@g.us') && !c.id.endsWith('@lid')) {
                const jid = c.id;
                const contactNumber = jid.split('@')[0] || '';
                const lidRecord = c.lid ? lidInfo.get(c.lid) : null;
                const dir = resolver.getIdentity(jid);
                const contactName = c.name || lidRecord?.name || dir?.name || c.notify || lidRecord?.notify || c.verifiedName || null;
                let contactPushName = c.notify || lidRecord?.notify || dir?.pushName || null;
                if (!contactPushName) {
                    contactPushName = resolver.getPushName(jid) || contactName || null;
                }
                if (!uniqueContactsMap.has(jid)) {
                    uniqueContactsMap.set(jid, {
                        id: jid,
                        number: contactNumber,
                        name: contactName,
                        pushName: contactPushName,
                        pushname: contactPushName,
                        crmName: dir?.crmName || null,
                        verifiedName: c.verifiedName || dir?.verifiedName || null,
                        lid: c.lid || dir?.lid || null,
                        isMyContact: Boolean(c.name)
                    });
                } else {
                    const existing = uniqueContactsMap.get(jid);
                    if (contactName && !existing.name) {
                        existing.name = contactName;
                    }
                    if (contactPushName && !existing.pushName) {
                        existing.pushName = contactPushName;
                        existing.pushname = contactPushName;
                    }
                    if (c.name) existing.isMyContact = true;
                }
            }
        }

        for (const c of chatList) {
            if (c?.id && !c.id.endsWith('@g.us') && !c.id.endsWith('@lid')) {
                const jid = c.id;
                const contactNumber = jid.split('@')[0] || '';
                const dir = resolver.getIdentity(jid);
                const chatName = c.name || dir?.name || null;
                const chatPushName = resolver.getPushName(jid) || dir?.pushName || chatName;
                if (!uniqueContactsMap.has(jid)) {
                    uniqueContactsMap.set(jid, {
                        id: jid,
                        number: contactNumber,
                        name: chatName,
                        pushName: chatPushName,
                        pushname: chatPushName,
                        crmName: dir?.crmName || null,
                        verifiedName: dir?.verifiedName || null,
                        lid: c.accountLid || dir?.lid || null,
                        isMyContact: false
                    });
                }
            }
        }

        let contacts = Array.from(uniqueContactsMap.values());

        if (number) {
            contacts = contacts.filter(c => matchPhone(c.number, number));
        }

        if (name) {
            contacts = contacts.filter(c => 
                (c.name && c.name.toLowerCase().includes(name)) || 
                (c.pushName && c.pushName.toLowerCase().includes(name))
            );
        }

        if (search) {
            contacts = contacts.filter(c => 
                matchPhone(c.number, search) ||
                (c.name && c.name.toLowerCase().includes(search)) ||
                (c.pushName && c.pushName.toLowerCase().includes(search))
            );
        }

        res.json({ success: true, count: contacts.length, contacts });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Falha ao buscar contatos.', detail: error.message });
    }
});

listRouter.post('/:sessionId/contacts/update', validateSessionParam, requireConnection, (req, res) => {
    try {
        const { number, name, pushName } = req.body || {};
        // P2-1: número/nome normalizados; domínio nunca recebe objeto/array.
        const v = new ValidationCollector('Faltando number e name (ou pushName).');
        const target = v.requireTarget('number', number, 'Faltando number e name (ou pushName).');
        const safeName = toSafeString(name);
        const safePushName = toSafeString(pushName);
        if (!safeName && !safePushName) {
            v.details.push({ field: 'name', message: 'Faltando number e name (ou pushName).' });
        }
        if (v.hasErrors) return v.respond(res);
        const updated = whatsapp.updateContact(req.params.sessionId, { number: target, name: safeName || undefined, pushName: safePushName || undefined });
        if (!updated) {
            return res.status(400).json({ success: false, error: 'Número de contato inválido.' });
        }
        res.json({ success: true, contact: updated });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Falha ao atualizar contato.', detail: error.message });
    }
});

listRouter.post('/:sessionId/contacts/sync', validateSessionParam, requireConnection, async (req, res) => {
    try {
        const result = await whatsapp.resyncSessionContacts(req.params.sessionId);
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Falha ao ressincronizar contatos.', detail: error.message });
    }
});

// P2-1: `contacts/save-device` extraído para `chatsSaveDevice.js` (limite de 350 linhas).
listRouter.post('/:sessionId/contacts/save-device', validateSessionParam, requireConnection, require('./chatsSaveDevice'));

module.exports = { router, listRouter };
