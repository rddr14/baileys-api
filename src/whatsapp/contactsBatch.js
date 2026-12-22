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
const { resolveDisplayName, toSessionDirView, toGlobalDirView } = require('../directoryDisplayName');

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

    function mergeInto(target, jid, entry) {
        const existing = target.get(jid);
        if (existing) {
            target.set(jid, {
                jid,
                pushName: existing.pushName || entry.pushName || null,
                name: existing.name || entry.name || null
            });
            return true;
        }
        if (target.size >= maxEntries) return false;
        target.set(jid, entry);
        return true;
    }

    for (const [sessId, sess] of Object.entries(sessions)) {
        if (sessId === excludeSessionId || !sess) continue;
        const sessIndex = buildContactIndexForStore({ store: sess.store, sock: sess.sock }, { maxEntries });
        for (const [jid, entry] of sessIndex) {
            mergeInto(index, jid, entry);
        }
    }

    return index;
}

// P3-2B: cache curto do índice `jid -> { pushName, name }` POR SESSÃO e
// paginação opcional vivem em `contactsIndexCache` (mantém este arquivo ≤350).
const {
    PUSHNAME_CACHE_TTL_MS,
    buildContactIndexForStore,
    buildSessionContactIndex,
    invalidatePushNameCache,
    onContactsUpsert,
    paginate,
    parseNonNegativeInt
} = require('./contactsIndexCache');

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

    // 2) Busca em LOTE (uma consulta por bloco de 500, no máximo; nomes privados
    // da sessão já mesclados por `resolveDisplayName` quando `sessionId` existe).
    const exactIdentities = globalDirectory.getIdentitiesByPhones(exactPhones, { sessionId: options.sessionId || null });
    // Fase 5: nome privado da sessão (TTL no SQL) por telefone, para priorizar
    // sobre contatos em memória sem consultas individuais (`IN (...)`) por JID.
    const sessionDirByPhone = options.sessionId
        ? globalDirectory.getSessionContactsByPhones(options.sessionId, exactPhones)
        : new Map();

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

    // 5) Índice de pushName. P3-2B: quando há sessão+store e não há exclusão,
    // usa o cache por sessão (TTL curto). Sempre inclui o índice global das
    // demais sessões (mantém o comportamento histórico de fallback cruzado).
    let pushIndex = new Map();
    if (includePushNameIndex) {
        const sessionIndex = (options.sessionId && options.store)
            ? buildSessionContactIndex(options.sessionId, options.store)
            : null;
        if (sessionIndex && !excludeSessionId) {
            const globalIndex = buildContactIndex({ excludeSessionId: options.sessionId });
            const merged = new Map(sessionIndex);
            for (const [jid, entry] of globalIndex) {
                if (!merged.has(jid)) merged.set(jid, entry);
            }
            pushIndex = merged;
        } else {
            pushIndex = buildContactIndex({ excludeSessionId });
        }
    }

    // 5) Identidade por TELEFONE apenas: nomes de contatos/chat não resolvem
    // `jid -> identity` quando o JID é de terceiro com o mesmo final (DDD 61
    // vs DDD 11). Só o número canônico exato ou o `br_ddd_last8` casam.
    const identityByPhone = new Map();
    function getPrivateIdentity(phone) {
        if (!options.sessionId) return null;
        const canonical = globalDirectory.normalizePhone(phone);
        if (!canonical) return null;
        const row = globalDirectory.getSessionContact(options.sessionId, canonical);
        if (!row?.addressbook_name && !row?.crm_name) return null;
        const privateName = row.addressbook_name || row.crm_name;
        return {
            phone: canonical,
            jid: `${canonical}@s.whatsapp.net`,
            name: privateName,
            pushName: privateName,
            crmName: row.crm_name || null,
            crmContext: null,
            addressbookName: row.addressbook_name || null,
            verifiedName: null,
            isBusiness: false
        };
    }
    function getPhoneIdentity(phone) {
        if (!phone) return null;
        if (identityByPhone.has(phone)) return identityByPhone.get(phone);
        const canonical = globalDirectory.normalizePhone(phone);
        let identity = canonical ? (exactIdentities.get(canonical) || fuzzyByOriginal.get(canonical) || null) : null;
        // Nome privado (`session_contacts`) da sessão corrente: só por telefone
        // exato — sem o fallback fuzzy que resolveria a variante de DDD 61.
        if (!identity && canonical && options.sessionId) {
            const row = globalDirectory.getSessionContact(options.sessionId, canonical);
            if (row?.addressbook_name || row?.crm_name) {
                const privateName = row.addressbook_name || row.crm_name;
                identity = {
                    phone: canonical,
                    jid: `${canonical}@s.whatsapp.net`,
                    name: privateName,
                    pushName: privateName,
                    crmName: row.crm_name || null
                };
            }
        }
        identityByPhone.set(phone, identity);
        return identity;
    }

    function getIdentity(jid) {
        const mapped = identityByJid.has(jid) ? identityByJid.get(jid) : null;
        if (mapped) return mapped;
        const privateIdentity = getPrivateIdentity(jid);
        if (privateIdentity) return privateIdentity;
        return getPhoneIdentity(jid);
    }

    function getPushName(jid) {
        if (!jid) return null;
        if (/^\d{8,15}$/.test(jid) && options.sessionId) {
            // Chave "apenas número" do store: só o telefone privado exato.
            const row = globalDirectory.getSessionContact(options.sessionId, jid);
            if (row?.addressbook_name || row?.crm_name) return row.addressbook_name || row.crm_name;
        }
        // 1) Nome privado da sessão por telefone exato / `br_ddd_last8` — nunca
        // por sufixo de 8 dígitos de outro DDD (evita vazamento 61 <-> 11).
        const privateIdentity = getPrivateIdentity(jid);
        if (privateIdentity) return privateIdentity.pushName || privateIdentity.name;
        const phoneIdentity = options.sessionId ? getPhoneIdentity(jid) : null;
        if (phoneIdentity?.pushName || phoneIdentity?.name) {
            return phoneIdentity.pushName || phoneIdentity.name;
        }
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
        // Fase 5: ordem ÚNICA de nomes — contato em memória, `session_contacts`
        // da sessão (se houver) e fatos globais, via `resolveDisplayName`.
        const phone = phoneByJid.get(jid) || globalDirectory.normalizePhone(jid);
        const sessionDir = phone ? sessionDirByPhone.get(phone) || null : null;
        const displayName = resolveDisplayName({
            sessionContact: entry ? { name: entry.name, notify: entry.pushName } : null,
            sessionDir: toSessionDirView(sessionDir),
            globalDir: toGlobalDirView(identity)
        });
        return {
            identity,
            pushName: displayName || entry?.pushName || identity?.pushName || identity?.name || null,
            name: displayName || entry?.name || identity?.name || null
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

    // 2. Identidade global + nome privado por telefone exato (`br_ddd_last8`).
    const phoneIdentity = globalDirectory.resolveIdentity(`${cleanNumber}@s.whatsapp.net`);
    if (phoneIdentity?.pushName || phoneIdentity?.name) {
        return phoneIdentity.pushName || phoneIdentity.name;
    }

    // 3. Mensagens recebidas e contatos das outras sessões (uma passada por sessão).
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
    PUSHNAME_CACHE_TTL_MS,
    buildContactIndex,
    buildContactResolver,
    buildSessionContactIndex,
    findGlobalPushNameFast,
    invalidatePushNameCache,
    normalizeJidList,
    onContactsUpsert,
    paginate,
    parseNonNegativeInt
};
