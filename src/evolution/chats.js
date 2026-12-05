const express = require('express');
const router = express.Router();
const { formatJid } = require('../http/jid');
const { whatsapp, requireConnection, resolveJid, validateInstanceParam } = require('./shared');
const { handleFindContacts } = require('./findContactsHelper');
const { buildContactResolver } = require('../whatsapp/contactsBatch');

// ==========================================
// CHAT E PRESENÇA (Evolution Compat)
// ==========================================

// POST /chat/whatsappNumbers/:instance
router.post('/chat/whatsappNumbers/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { instance } = req.params;
        const { numbers } = req.body;
        const sock = whatsapp.getSocket(instance);
        const store = whatsapp.getStore(instance);
        const list = Array.isArray(numbers) ? numbers : [numbers];


        const results = [];
        for (const num of list) {
            const clean = String(num).replace(/[^0-9]/g, '');
            const [check] = await sock.onWhatsApp(clean);
            if (check && check.exists) {
                const jid = check.jid;
                if (check.lid) {
                    whatsapp.globalDirectory.recordLidMapping(check.lid, jid);
                }

                let name = null;

                // 1. Tenta pegar da store de contatos
                const contact = store?.contacts?.[jid] || store?.contacts?.[clean];
                if (contact && (contact.name || contact.notify || contact.verifiedName)) {
                    name = contact.name || contact.notify || contact.verifiedName;
                }

                // 2. Tenta pegar da store de chats
                if (!name && store?.chats?.[jid]) {
                    name = store.chats[jid].name || store.chats[jid].pushName;
                }

                // 3. Tenta pegar do último pushName de mensagens recebidas (!fromMe)
                if (!name && store?.messages?.[jid]) {
                    const msgs = store.messages[jid];
                    for (let i = msgs.length - 1; i >= 0; i--) {
                        if (!msgs[i].key?.fromMe && msgs[i].pushName) {
                            name = msgs[i].pushName;
                            break;
                        }
                    }
                }

                // 4. Busca pushName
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
                // P1-3: `findGlobalPushName` usa resumo por sessão (não varre o
                // histórico inteiro por número); identidade via memória + diretório.
                if (!pushName) {
                    pushName = whatsapp.findGlobalPushName(jid) || null;
                }

                const dir = whatsapp.globalDirectory.resolveIdentity(jid)
                    || whatsapp.globalDirectory.resolveIdentity(clean);

                results.push({
                    jid: jid,
                    exists: true,
                    number: clean,
                    name: name || dir?.name || pushName || null,
                    pushName: pushName || dir?.pushName || name || null,
                    pushname: pushName || dir?.pushName || name || null,
                    crmName: dir?.crmName || null,
                    lid: check.lid || contact?.lid || dir?.lid || null
                });
            } else {
                results.push({
                    jid: null,
                    exists: false,
                    number: clean,
                    name: null,
                    pushName: null,
                    pushname: null,
                    lid: null
                });
            }
        }
        res.json(results);
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST /chat/sendPresence/:instance
router.post('/chat/sendPresence/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { instance } = req.params;
        const { number, presence, delay } = req.body;
        const sock = whatsapp.getSocket(instance);
        const jid = await resolveJid(sock, number);

        await sock.sendPresenceUpdate(presence || 'composing', jid);
        if (delay && delay > 0) {
            setTimeout(async () => {
                try {
                    await sock.sendPresenceUpdate('paused', jid);
                } catch (_) { }
            }, delay);
        }
        res.json({ status: 'SUCCESS' });
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST /chat/markMessageAsRead/:instance
router.post('/chat/markMessageAsRead/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { instance } = req.params;
        const { readMessages } = req.body;
        const sock = whatsapp.getSocket(instance);

        if (Array.isArray(readMessages)) {
            const keys = readMessages.map(m => ({
                remoteJid: m.remoteJid,
                id: m.id,
                participant: m.participant || m.remoteJid
            }));
            await sock.readMessages(keys);
        }
        res.json({ status: 'SUCCESS' });
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST /chat/markChatUnread/:instance
router.post('/chat/markChatUnread/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { instance } = req.params;
        const { chat } = req.body;
        const sock = whatsapp.getSocket(instance);
        const jid = formatJid(chat);

        await sock.chatModify({ markRead: false }, jid);
        res.json({ status: 'SUCCESS' });
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST /chat/findChats/:instance
router.post('/chat/findChats/:instance', validateInstanceParam, requireConnection, (req, res) => {
    try {
        const { instance } = req.params;
        const store = whatsapp.getStore(instance);
        const chatList = Object.values(store.chats || {});
        // P1-3: pushName resolvido em LOTE (índice em memória) — sem O(n²).
        const resolver = buildContactResolver(chatList.map((c) => c?.id).filter(Boolean));
        const chats = chatList.map(c => {
            const jid = c.id;
            const msgs = store.messages?.[jid] || [];
            const lastMsg = msgs.length > 0 ? msgs[msgs.length - 1] : null;
            const cleanNum = jid ? jid.split('@')[0] : '';
            const contact = store.contacts?.[jid] || (cleanNum ? store.contacts?.[cleanNum] : null);
            const pushName = contact?.notify
                || (!lastMsg?.key?.fromMe ? lastMsg?.pushName : null)
                || resolver.getPushName(jid)
                || c.pushName
                || c.name
                || null;
            const name = contact?.name || c.name || pushName || null;

            return {
                remoteJid: jid,
                remoteJidAlt: lastMsg?.key?.remoteJidAlt || null,
                pushName,
                name,
                isSaved: Boolean(contact?.name),
                profilePicUrl: null,
                lastMessage: lastMsg ? {
                    key: lastMsg.key,
                    pushName: lastMsg.pushName,
                    messageTimestamp: lastMsg.messageTimestamp,
                    message: lastMsg.message
                } : null
            };
        });
        res.json(chats);
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST & GET /chat/findContacts/:instance
router.post('/chat/findContacts/:instance', validateInstanceParam, requireConnection, handleFindContacts);
router.get('/chat/findContacts/:instance', validateInstanceParam, requireConnection, handleFindContacts);

// POST /chat/updateContact/:instance (Atualiza ou define o nome de um contato localmente)
router.post('/chat/updateContact/:instance', validateInstanceParam, requireConnection, (req, res) => {
    try {
        const { instance } = req.params;
        const { number, name, pushName } = req.body;
        if (!number || (!name && !pushName)) {
            return res.status(400).json({ status: 'ERROR', message: 'Parâmetro number e name (ou pushName) são obrigatórios.' });
        }
        const updated = whatsapp.updateContact(instance, { number, name, pushName });
        res.json({ status: 'SUCCESS', contact: updated });
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST /chat/syncContacts/:instance (Força ressincronização de contatos com o WhatsApp)
router.post('/chat/syncContacts/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { instance } = req.params;
        const result = await whatsapp.resyncSessionContacts(instance);
        res.json({ status: 'SUCCESS', result });
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST /chat/fetchHistoryOnDemand/:instance (Solicita histórico sob demanda para um chat/grupo)
router.post('/chat/fetchHistoryOnDemand/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { instance } = req.params;
        const { jid, remoteJid, count } = req.body || {};
        const targetJid = jid || remoteJid;
        if (!targetJid) {
            return res.status(400).json({ status: 'ERROR', message: 'Parâmetro jid é obrigatório.' });
        }
        const result = await whatsapp.fetchChatHistory(instance, { jid: targetJid, count });
        res.json(result);
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST /chat/saveContactOnDevice/:instance (Salva/edita contato na agenda do aparelho WhatsApp)
router.post('/chat/saveContactOnDevice/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { instance } = req.params;
        const { phone, number, name } = req.body || {};
        const targetPhone = phone || number;
        if (!targetPhone || !name) {
            return res.status(400).json({ status: 'ERROR', message: 'Parâmetros phone e name são obrigatórios.' });
        }
        const result = await whatsapp.saveContactToWhatsApp(instance, { phone: targetPhone, name });
        res.json(result);
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
});

// POST /chat/findMessages/:instance (Histórico com paginação)
router.post('/chat/findMessages/:instance', validateInstanceParam, requireConnection, (req, res) => {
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
});

// POST /chat/getBase64FromMediaMessage/:instance
router.post('/chat/getBase64FromMediaMessage/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { instance } = req.params;
        const { message } = req.body;
        const messageId = message?.key?.id;

        if (!messageId) {
            return res.status(400).json({ error: 'message.key.id é obrigatório.' });
        }

        const buffer = await whatsapp.downloadMedia(instance, messageId);
        const meta = whatsapp.getMessageMetadata(instance, messageId);
        res.json({
            base64: buffer.toString('base64'),
            mimetype: meta.mimetype || 'application/octet-stream',
            fileName: meta.fileName || 'file'
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// POST /chat/fetchProfilePictureUrl/:instance
router.post('/chat/fetchProfilePictureUrl/:instance', validateInstanceParam, requireConnection, async (req, res) => {
    try {
        const { instance } = req.params;
        const { number } = req.body;
        const sock = whatsapp.getSocket(instance);
        const jid = await resolveJid(sock, number);

        try {
            const url = await sock.profilePictureUrl(jid, 'image');
            res.json({ profilePictureUrl: url });
        } catch (_) {
            res.json({ profilePictureUrl: null });
        }
    } catch (e) {
        res.status(500).json({ profilePictureUrl: null });
    }
});

module.exports = router;
