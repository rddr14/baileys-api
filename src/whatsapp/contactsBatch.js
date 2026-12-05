'use strict';

/**
 * Resolução em LOTE de identidades/pushName para listagens de contatos e chats
 * (fase P1-3).
 *
 * Motivação: `/contacts`, `/chat/findContacts`, `/chat/findChats` e
 * `findGlobalPushName` resolviam cada JID individualmente (`resolveIdentity` por
 * item → N queries + varredura de todos os stores por item). Aqui:
 *
 * - identidades do diretório global são buscadas em LOTE (`getIdentitiesByPhones`);
 * - JIDs `@lid` são resolvidos pelo `lid -> telefone` em lote (resolveIdentity por
 *   LID, normalmente pequeno) e o telefone entra no lote de identidades;
 * - pushName de fallback é resolvido com ÍNDICE em memória (Map `jid -> pushName`)
 *   construído UMA vez por chamada, com cap de entradas (eviction segura), em vez
 *   de varrer todos os stores para cada JID.
 *
 * Compatibilidade: o objeto de identidade devolvido tem o mesmo formato de
 * `globalDirectory.resolveIdentity` (match exato + fallback fuzzy BR).
 *
 * Depende apenas de `state` (funções puras) e `globalDirectory` (sem ciclos;
 * `contacts`/`routes`/`evolution` consomem este módulo).
 */

const globalDirectory = require('../globalDirectory');
const { sessions } = require('./state');

const DEFAULT_MAX_INDEX_ENTRIES = 50000;
// Cap de memória do índice (proteção contra stores gigantes).
const MAX_INDEX_ENTRIES = Math.max(1000, Number(process.env.PUSHNAME_INDEX_MAX_ENTRIES) || DEFAULT_MAX_INDEX_ENTRIES);

function isValidName(name) {
    return Boolean(name) && !globalDirectory.isInvalidName(name);
}

function getJidPhonePart(jid) {
    if (!jid || typeof jid !== 'string') return null;
    if (jid.endsWith('@lid') || jid.endsWith('@g.us')) return null;
    return globalDirectory.normalizePhone(jid);
}

/** Normaliza, deduplica e descarta grupos/entradas inválidas. */
function normalizeJidList(jids) {
    const out = [];
    const seen = new Set();
    for (const raw of jids || []) {
        const jid = typeof raw === 'string' ? raw.trim() : null;
        if (!jid || seen.has(jid) || jid.endsWith('@g.us')) continue;
        seen.add(jid);
        out.push(jid);
    }
    return out;
}

/**
 * Índice em memória `jid -> { jid, pushName, name }` em UMA varredura dos stores.
 * O primeiro nome válido de cada JID vence; ao atingir `maxEntries` novos JIDs
 * são ignorados (eviction segura por ausência, sem remover os já indexados).
 */
function buildContactIndex({ excludeSessionId = null, maxEntries = MAX_INDEX_ENTRIES } = {}) {
    const index = new Map();

    function setEntry(jid, { pushName, name } = {}) {
        if (!jid) return;
        const existing = index.get(jid);
        if (existing) {
            const nextPush = existing.pushName || (isValidName(pushName) ? pushName.trim() : null);
            const nextName = existing.name || (isValidName(name) ? name.trim() : null);
            index.set(jid, { jid, pushName: nextPush, name: nextName });
            return;
        }
        if (index.size >= maxEntries) return;
        index.set(jid, {
            jid,
            pushName: isValidName(pushName) ? pushName.trim() : null,
            name: isValidName(name) ? name.trim() : null
        });
    }

    for (const [sessId, sess] of Object.entries(sessions)) {
        if (sessId === excludeSessionId || !sess) continue;

        // `me` (contato dono da sessão) costuma ser o nome mais confiável.
        const me = sess.sock?.authState?.creds?.me;
        if (isValidName(me?.name) && me?.id) {
            const mePhone = String(me.id).split(':')[0].split('@')[0].replace(/\D/g, '');
            if (mePhone) setEntry(`${mePhone}@s.whatsapp.net`, { pushName: me.name, name: me.name });
        }

        const store = sess.store;
        if (!store) continue;

        for (const [key, contact] of Object.entries(store.contacts || {})) {
            const contactId = contact?.id || key;
            const jid = contactId && contactId.includes('@') ? contactId : `${key}@s.whatsapp.net`;
            setEntry(jid, { pushName: contact?.notify, name: contact?.name });
        }

        // Sempre regride da mensagem mais recente para a mais antiga.
        for (const list of Object.values(store.messages || {})) {
            if (!Array.isArray(list)) continue;
            for (let i = list.length - 1; i >= 0; i--) {
                const msg = list[i];
                if (msg?.key?.fromMe || !isValidName(msg?.pushName)) continue;
                const jid = msg?.key?.remoteJid;
                if (jid && !jid.endsWith('@g.us') && !index.has(jid)) {
                    setEntry(jid, { pushName: msg.pushName });
                }
            }
        }
    }

    return index;
}

/** Números móveis BR com/sem o 9º dígito (mesma regra do `findExistingIdentityRow`). */
function isBrazilMobile(phone) {
    return phone.startsWith('55') && (phone.length === 12 || phone.length === 13);
}

/** Telefone com DDI 55 (o fallback fuzzy só casa chaves começando com `55`). */
function withBrazilCountryCode(phone) {
    return phone.startsWith('55') ? phone : `55${phone}`;
}

/**
 * Resolve em lote identidades (diretório global) + pushName (índice em memória)
 * para uma lista de JIDs.
 *
 * @returns {{
 *   getIdentity: (jid: string) => object|null,
 *   getPushName: (jid: string) => string|null,
 *   getContactInfo: (jid: string) => { identity: object|null, pushName: string|null, name: string|null }
 * }}
 */
function buildContactResolver(jids, options = {}) {
    const list = normalizeJidList(jids);
    const excludeSessionId = options.excludeSessionId || null;
    const includePushNameIndex = options.includePushNameIndex !== false;

    // 1) LIDs: resolve o telefone pelo mapeamento (poucos por listagem).
    const phoneByLid = new Map();
    for (const jid of list) {
        if (!jid.endsWith('@lid')) continue;
        const resolvedLid = globalDirectory.resolveIdentity(jid);
        if (resolvedLid?.phone) phoneByLid.set(jid, resolvedLid.phone);
    }

    const phoneByJid = new Map();
    const exactPhones = [];
    for (const jid of list) {
        const phone = jid.endsWith('@lid') ? phoneByLid.get(jid) || null : getJidPhonePart(jid);
        if (!phone) continue;
        phoneByJid.set(jid, phone);
        exactPhones.push(phone);
    }

    // 2) Busca em LOTE (uma consulta por bloco de 500, no máximo).
    const exactIdentities = globalDirectory.getIdentitiesByPhones(exactPhones);

    // 3) Fallback fuzzy BR em lote, só para os que não tiveram match exato.
    const fuzzyOriginals = [];
    for (const phone of exactPhones) {
        if (!exactIdentities.has(phone) && isBrazilMobile(phone)) fuzzyOriginals.push(phone);
    }
    const fuzzyIdentities = globalDirectory.getIdentitiesByPhones(
        fuzzyOriginals.map(withBrazilCountryCode)
    );
    const fuzzyByOriginal = new Map();
    for (const phone of fuzzyOriginals) {
        const match = fuzzyIdentities.get(withBrazilCountryCode(phone));
        if (match) fuzzyByOriginal.set(phone, match);
    }

    // 4) Mapa final `jid -> identity`.
    const identityByJid = new Map();
    for (const jid of list) {
        const phone = phoneByJid.get(jid);
        if (phone) {
            identityByJid.set(jid, exactIdentities.get(phone) || fuzzyByOriginal.get(phone) || null);
        } else if (jid.endsWith('@lid')) {
            identityByJid.set(jid, globalDirectory.resolveIdentity(jid));
        } else {
            identityByJid.set(jid, null);
        }
    }

    // 5) Índice em memória de pushName (uma varredura no total).
    const pushIndex = includePushNameIndex ? buildContactIndex({ excludeSessionId }) : new Map();

    function getIdentity(jid) {
        return identityByJid.get(jid) || null;
    }

    function getPushName(jid) {
        if (!jid) return null;
        const identity = getIdentity(jid);
        if (identity?.pushName || identity?.name) return identity.pushName || identity.name;
        const entry = pushIndex.get(jid);
        if (entry?.pushName) return entry.pushName;
        const lid = globalDirectory.normalizeLid(jid);
        const lidEntry = lid ? pushIndex.get(lid) : null;
        if (lidEntry?.pushName || lidEntry?.name) return lidEntry.pushName || lidEntry.name;
        return entry?.name || null;
    }

    function getContactInfo(jid) {
        const identity = getIdentity(jid);
        const entry = pushIndex.get(jid) || null;
        return {
            identity,
            pushName: entry?.pushName || identity?.pushName || identity?.name || null,
            name: entry?.name || identity?.name || null
        };
    }

    return { getIdentity, getPushName, getContactInfo };
}

/** JIDs plausíveis de um número num store (chave completa e apenas o número). */
function getStoreLookupKeys(jid, cleanNumber) {
    const keys = [];
    if (jid) keys.push(jid);
    if (cleanNumber && !keys.includes(cleanNumber)) keys.push(cleanNumber);
    return keys;
}

/**
 * Versão otimizada do antigo `findGlobalPushName` para UM alvo (P1-3):
 * - diretório global resolvido pelo mesmo `resolveIdentity` (exato + fuzzy), que
 *   também cobre o `@lid`;
 * - fallback percorre os stores uma vez por sessão, direto nas chaves do JID
 *   (mensagens recebidas mais recentes/contatos), em vez de varrer tudo.
 * Mantém a precedência histórica: diretório → `me` → mensagens → contatos.
 */
function findGlobalPushNameFast(phoneOrJidOrLid, excludeSessionId = null) {
    if (!phoneOrJidOrLid) return null;
    const rawStr = String(phoneOrJidOrLid);

    const resolved = globalDirectory.resolveIdentity(rawStr);
    if (resolved?.pushName || resolved?.name) {
        return resolved.pushName || resolved.name;
    }

    if (rawStr.includes('@lid')) {
        const lidKey = globalDirectory.normalizeLid(rawStr) || rawStr;
        for (const [sessId, sess] of Object.entries(sessions)) {
            if (sessId === excludeSessionId) continue;
            const c = sess?.store?.contacts?.[lidKey];
            if (isValidName(c?.notify)) return c.notify;
            if (isValidName(c?.name)) return c.name;
        }
        return null;
    }

    const cleanNumber = rawStr.replace(/@.*/g, '').replace(/[^0-9]/g, '');
    if (!cleanNumber) return null;
    const jid = `${cleanNumber}@s.whatsapp.net`;
    const lookupKeys = getStoreLookupKeys(jid, cleanNumber);
    const last8 = cleanNumber.length >= 8 ? cleanNumber.slice(-8) : cleanNumber;

    const sessionEntries = Object.entries(sessions).filter(([sessId]) => sessId !== excludeSessionId);

    // 1. Alguma sessão é do próprio dono deste número?
    for (const [, sess] of sessionEntries) {
        const me = sess?.sock?.authState?.creds?.me;
        if (!me?.name) continue;
        const mePhone = me.id ? String(me.id).split(':')[0].split('@')[0] : '';
        if (mePhone === cleanNumber || (mePhone.length >= 8 && cleanNumber.length >= 8 && mePhone.slice(-8) === last8)) {
            return me.name;
        }
    }

    // 2. Mensagens recebidas e contatos das outras sessões (uma passada por sessão).
    for (const [, sess] of sessionEntries) {
        const store = sess?.store;
        if (!store) continue;

        for (const key of lookupKeys) {
            const msgs = store.messages?.[key];
            if (!Array.isArray(msgs)) continue;
            for (let i = msgs.length - 1; i >= 0; i--) {
                if (!msgs[i].key?.fromMe && isValidName(msgs[i].pushName)) return msgs[i].pushName;
            }
        }

        for (const key of lookupKeys) {
            const c = store.contacts?.[key];
            if (c?.notify && c.notify !== c.name && isValidName(c.notify)) return c.notify;
            if (isValidName(c?.name)) return c.name;
        }
    }

    return null;
}

module.exports = {
    MAX_INDEX_ENTRIES,
    buildContactIndex,
    buildContactResolver,
    findGlobalPushNameFast,
    normalizeJidList
};
