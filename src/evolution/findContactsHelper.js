const whatsapp = require('../whatsapp');
const { matchPhone } = require('../http/jid');
const { buildContactResolver, paginate } = require('../whatsapp/contactsBatch');
const { cachedOnWhatsApp } = require('../utils/onWhatsAppCache');

// POST ou GET /chat/findContacts/:instance (Busca de contatos por número ou nome)
const handleFindContacts = async (req, res) => {
    try {
        const { instance } = req.params;
        const store = whatsapp.getStore(instance);
        const sock = whatsapp.getSocket(instance);

        const body = req.body || {};
        const where = body.where || {};
        const query = (body.query || body.search || req.query.query || req.query.search || '').trim().toLowerCase();
        const filterName = (where.name || where.pushName || body.name || req.query.name || '').trim().toLowerCase();
        const filterNumber = (where.number || where.id || where.remoteJid || body.number || req.query.number || '').replace(/[^0-9]/g, '');

        // Mapeia lid -> jid real (@s.whatsapp.net) para evitar duplicatas @lid
        const lidToJid = new Map();
        const lidInfo = new Map();

        for (const c of Object.values(store.contacts || {})) {
            if (!c?.id || c.id.endsWith('@g.us')) continue;
            if (c.id.endsWith('@lid')) {
                lidInfo.set(c.id, c);
            } else if (c.lid) {
                lidToJid.set(c.lid, c.id);
            }
        }
        for (const ch of Object.values(store.chats || {})) {
            if (ch?.id && !ch.id.endsWith('@g.us') && !ch.id.endsWith('@lid') && ch.accountLid) {
                lidToJid.set(ch.accountLid, ch.id);
            }
        }

        // P1-3: identidades resolvidas em LOTE + índice em memória de pushName
        // (sem N+1 de `resolveIdentity`/`findGlobalPushName` por contato).
        const contactList = Object.values(store.contacts || {});
        const chatList = Object.values(store.chats || {});
        const resolver = buildContactResolver([
            ...contactList
                .filter((c) => c?.id && !c.id.endsWith('@g.us') && !c.id.endsWith('@lid'))
                .map((c) => c.id),
            ...chatList
                .filter((c) => c?.id && !c.id.endsWith('@g.us') && !c.id.endsWith('@lid'))
                .map((c) => c.id)
        ], { sessionId: instance, store });

        const uniqueContactsMap = new Map();
        for (const c of contactList) {
            if (!c?.id || c.id.endsWith('@g.us')) continue;
            if (c.id.endsWith('@lid')) {
                // Se temos o JID real para esse @lid, apenas mesclamos mais abaixo
                continue;
            }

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
                    remoteJid: jid,
                    number: contactNumber,
                    pushName: contactPushName,
                    pushname: contactPushName,
                    name: contactName,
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

        for (const c of chatList) {
            if (!c?.id || c.id.endsWith('@g.us') || c.id.endsWith('@lid')) continue;
            const jid = c.id;
            const contactNumber = jid.split('@')[0] || '';
            const dir = resolver.getIdentity(jid);
            const chatName = c.name || dir?.name || null;
            const chatPushName = resolver.getPushName(jid) || dir?.pushName || chatName;
            if (!uniqueContactsMap.has(jid)) {
                uniqueContactsMap.set(jid, {
                    id: jid,
                    remoteJid: jid,
                    number: contactNumber,
                    pushName: chatPushName,
                    pushname: chatPushName,
                    name: chatName,
                    crmName: dir?.crmName || null,
                    verifiedName: dir?.verifiedName || null,
                    lid: c.accountLid || dir?.lid || null,
                    isMyContact: false
                });
            }
        }

        let contacts = Array.from(uniqueContactsMap.values());

        if (filterNumber) {
            contacts = contacts.filter(c => matchPhone(c.number, filterNumber));
        }

        if (filterName) {
            contacts = contacts.filter(c =>
                (c.name && c.name.toLowerCase().includes(filterName)) ||
                (c.pushName && c.pushName.toLowerCase().includes(filterName)) ||
                (c.crmName && c.crmName.toLowerCase().includes(filterName))
            );
        }

        if (query) {
            contacts = contacts.filter(c =>
                matchPhone(c.number, query) ||
                (c.name && c.name.toLowerCase().includes(query)) ||
                (c.pushName && c.pushName.toLowerCase().includes(query)) ||
                (c.crmName && c.crmName.toLowerCase().includes(query))
            );
        }

        // Complementa com matches do diretório global (CRM + histórico unificado)
        if (filterNumber || filterName || query) {
            const existingJids = new Set(contacts.map(c => c.id));
            const dirMatches = [];
            if (filterNumber) {
                const resolved = whatsapp.globalDirectory.resolveIdentity(filterNumber);
                if (resolved) dirMatches.push(resolved);
            }
            const textTerm = filterName || query;
            if (textTerm) {
                const resolved = /^\d{8,}$/.test(textTerm)
                    ? whatsapp.globalDirectory.resolveIdentity(textTerm)
                    : null;
                if (resolved) dirMatches.push(resolved);
                dirMatches.push(...whatsapp.globalDirectory.searchIdentities(textTerm, 50));
            }

            for (const dir of dirMatches) {
                if (!dir?.jid || existingJids.has(dir.jid)) continue;
                existingJids.add(dir.jid);
                contacts.push({
                    id: dir.jid,
                    remoteJid: dir.jid,
                    number: dir.phone,
                    pushName: dir.pushName || dir.name || null,
                    pushname: dir.pushName || dir.name || null,
                    name: dir.name || dir.pushName || null,
                    crmName: dir.crmName || null,
                    verifiedName: dir.verifiedName || null,
                    lid: dir.lid || null,
                    isMyContact: Boolean(dir.addressbookName)
                });
            }
        }

        // Se buscou por um número específico (>=10 dígitos) e não estava na store, resolve online via onWhatsApp
        const targetPhoneLookup = filterNumber || (/^\d{10,}$/.test(query) ? query : '');
        if (contacts.length === 0 && targetPhoneLookup && targetPhoneLookup.length >= 10 && sock) {
            try {
                const [check] = await cachedOnWhatsApp(sock, targetPhoneLookup);
                if (check && check.exists && check.jid) {
                    if (check.lid) {
                        whatsapp.globalDirectory.recordLidMapping(check.lid, check.jid);
                    }
                    const single = buildContactResolver([check.jid]);
                    const dir = single.getIdentity(check.jid);
                    const resolvedName = dir?.name || single.getPushName(check.jid) || null;
                    const resolvedPush = dir?.pushName || resolvedName;
                    contacts.push({
                        id: check.jid,
                        remoteJid: check.jid,
                        number: check.jid.split('@')[0],
                        pushName: resolvedPush,
                        pushname: resolvedPush,
                        name: resolvedName,
                        crmName: dir?.crmName || null,
                        verifiedName: dir?.verifiedName || null,
                        lid: check.lid || dir?.lid || null,
                        isMyContact: Boolean(dir?.addressbookName)
                    });
                }
            } catch (_) { }
        }

        const pageLimit = req.query.limit !== undefined ? req.query.limit : body.limit;
        const pageOffset = req.query.offset !== undefined ? req.query.offset : body.offset;
        res.json(paginate(contacts, { limit: pageLimit, offset: pageOffset }));
    } catch (e) {
        res.status(500).json({ status: 'ERROR', message: e.message });
    }
};

module.exports = { handleFindContacts };
