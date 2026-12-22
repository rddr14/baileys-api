'use strict';

/**
 * Captura de contatos vindos dos eventos do Baileys (Fase 4 — captura-baileys).
 *
 * Módulo PURO de parse/orquestração (recebe `store`/helpers por parâmetro;
 * nunca lê o socket diretamente nem importa `store`/`contacts` — sem ciclos):
 * - `getSessionSelf(store, sock)`: dono da sessão (`sock.user`) — telefone/nome.
 * - `parseVcardsFromMessage`/`collectVcardsFromMessage`: cada bloco
 *   `BEGIN:VCARD...END:VCARD` é isolado e `FN` é associado ao telefone do MESMO
 *   bloco (`waid=`/`TEL`). Nunca usa `remoteJid`; descarta blocos ambíguos
 *   (múltiplos telefones ou nenhum).
 * - `persistVcardCapture`: grava apenas nome privado da sessão
 *   (`source_type = 'vcard'`), bloqueando auto-contaminação.
 * - `reconcileFullSync`: lote de agenda com UUID + `reconcileSessionAgenda`.
 * - `rememberPushName`: bloqueia `fromMe` e auto-contaminação.
 * - `createFullAgendaSession`/`purgeStaleSessionAgenda`: UUID estável por sync
 *   completo (reenvios do Baileys não recriam/apagam o lote em andamento).
 *
 * Guardrails de nome/telefone: `directorySanitizer`/`directoryPhone`.
 */

const { randomUUID } = require('node:crypto');
const { canonicalizePhoneE164 } = require('../directoryPhone');
const { sanitizeContactName, isSelfContamination } = require('../directorySanitizer');

const VCARD_BLOCK = /BEGIN:VCARD([\s\S]*?)END:VCARD/gi;
const MAX_UNFOLD_DEPTH = 3;

/** Telefones (`waid=`/`TEL`) e nome (`FN`) de um único conteúdo de vCard. */
function parseVcardBlock(content) {
    const phones = new Set();
    const addPhone = (raw) => {
        const phone = canonicalizePhoneE164(raw);
        if (phone) phones.add(phone);
    };
    const lines = String(content || '').split(/\r?\n/);
    const unfolded = [];
    for (const line of lines) {
        if (/^\s/.test(line) && unfolded.length) {
            unfolded[unfolded.length - 1] += line.trim();
        } else {
            unfolded.push(line);
        }
    }

    for (const line of unfolded) {
        const waid = line.match(/\bwaid\s*[=:]\s*([+\d][\d\s()-]*\d)/i);
        if (waid) addPhone(waid[1]);
        const tel = line.match(/^(?:item\d+\.)?TEL(?:;[^:]*)?:\s*(?:tel:)?([+\d][\d\s()-]*\d)/i);
        if (tel) addPhone(tel[1]);
    }

    let structuredName = null;
    let fnName = null;
    for (const line of unfolded) {
        // `N;CHARSET=UTF-8:Familia;Nome;;;` (estrutural, sem prefixo audio/photo).
        const structured = line.match(/^N\s*;\s*CHARSET=[^:]*:\s*(.+)$/i) || line.match(/^N:\s*(.+)$/i);
        if (structured) {
            const parts = structured[1].split(';').map((part) => part.trim()).filter(Boolean);
            structuredName = sanitizeContactName(parts.slice().reverse().join(' '));
        }
        const fn = line.match(/^FN\s*(?:;[^:]*)?:\s*(.+)$/i);
        if (fn && !fnName) fnName = sanitizeContactName(fn[1]);
    }
    return { phones: Array.from(phones), name: fnName || structuredName };
}

/** Dono da sessão (`user`) como telefone canônico + nome higienizado. */
function getSessionSelf(store, sock = null) {
    const source = sock || store?.sock || null;
    const user = source?.user || source?.authState?.creds?.me || null;
    return {
        sessionOwnPhone: canonicalizePhoneE164(user?.id) || canonicalizePhoneE164(user?.phone) || null,
        sessionOwnName: sanitizeContactName(user?.name || user?.notify || user?.verifiedName || null)
    };
}

/**
 * Extrai todos os vCards da mensagem (`contactMessage`/`contactsArrayMessage`).
 * O nome SÓ é aceito quando o bloco tem exatamente um telefone e um `FN` válido.
 *
 * @returns {Array<{phone:string, vcardFn:string}>}
 */
function parseVcardsFromMessage(message, unwrap) {
    if (!message || typeof message !== 'object') return [];
    const content = typeof unwrap === 'function' ? unwrap(message) : message;
    const cards = [];
    if (content.contactMessage) cards.push(content.contactMessage);
    if (Array.isArray(content.contactsArrayMessage?.contacts)) {
        cards.push(...content.contactsArrayMessage.contacts);
    }

    const result = [];
    for (const card of cards) {
        const vcard = typeof card?.vcard === 'string' ? card.vcard : '';
        VCARD_BLOCK.lastIndex = 0;
        let match = VCARD_BLOCK.exec(vcard);
        while (match) {
            const { phones, name } = parseVcardBlock(match[1]);
            if (phones.length === 1 && name) result.push({ phone: phones[0], vcardFn: name });
            match = VCARD_BLOCK.exec(vcard);
        }
    }
    return result;
}

/**
 * Persiste um vCard capturado ao vivo: apenas nome privado da sessão
 * (`source_type = 'vcard'`), com lote UUID da observação. NÃO grava em
 * `identities` (um vCard nunca reescreve `push_name` global) e bloqueia o nome
 * do dono da sessão em números de terceiros.
 *
 * @returns {string|null} telefone gravado.
 */
function persistVcardCapture(globalDirectory, { phone, vcardFn, sessionId, sessionOwnPhone, sessionOwnName }) {
    const normPhone = canonicalizePhoneE164(phone);
    const name = sanitizeContactName(vcardFn);
    if (!normPhone || !name || !sessionId) return null;
    if (isSelfContamination({ targetPhone: normPhone, candidateName: name, sessionOwnPhone, sessionOwnName })) {
        return null;
    }
    globalDirectory.upsertSessionContact(sessionId, normPhone, {
        addressbookName: name,
        vcardFn: name,
        sourceType: 'vcard',
        ttlDays: null,
        vcardSource: 'vcard_live',
        syncBatchId: randomUUID()
    });
    return normPhone;
}

/**
 * Parseia a mensagem e grava os vCards válidos na sessão atual.
 * @returns {string[]} telefones gravados.
 */
function collectVcardsFromMessage(globalDirectory, message, { sessionId, sessionOwnPhone, sessionOwnName, unwrap } = {}) {
    // Captura sem sessão inicializada: não grava em nenhuma sessão.
    if (!sessionId) return [];
    const written = [];
    for (const parsed of parseVcardsFromMessage(message, unwrap)) {
        const phone = persistVcardCapture(globalDirectory, {
            ...parsed,
            sessionId,
            sessionOwnPhone,
            sessionOwnName
        });
        if (phone) written.push(phone);
    }
    return written;
}

/**
 * Sync completo da agenda (`contacts.set`/`messaging-history.set`): gera um
 * `syncBatchId = crypto.randomUUID()` por lote, grava os contatos válidos com
 * `source_type = 'agenda'` e reconcilia no fim (somente se o lote não estiver
 * vazio). `writeContact(contact, batchId)` encapsula a gravação (mergeContact).
 *
 * @returns {{batchId:string, written:number, reconciled:number|string}}
 */
function reconcileFullSync(globalDirectory, sessionId, contacts, writeContact) {
    const batchId = randomUUID();
    let written = 0;
    for (const contact of Array.isArray(contacts) ? contacts : []) {
        if (!contact) continue;
        try {
            if (writeContact(contact, batchId)) written++;
        } catch (_) {
            // Contato malformado não derruba o lote.
        }
    }
    if (!written) return { batchId, written, reconciled: 0, reason: 'empty_batch' };
    // Reconcilia APENAS o lote desta sessão/instância (UUID já escopado).
    const result = globalDirectory.reconcileSessionAgenda(sessionId, batchId);
    return { batchId, written, reconciled: result?.reconciled ?? 0 };
}

/**
 * Agenda "observada" (`source_type = 'agenda'`) de uma sessão é sempre do lote
 * corrente: ao iniciar um novo lote, registros de agenda de lotes anteriores
 * (ou sem lote) da MESMA sessão são removidos. `manual`, `crm` e `vcard` nunca
 * são tocados. Linhas sem `phone_e164` em `session_contacts` são impossíveis
 * (PK), então nada de outra sessão/telefone é afetado.
 *
 * @returns {number} linhas antigas de agenda removidas.
 */
function purgeStaleSessionAgenda(globalDirectory, sessionId, batchId) {
    if (!globalDirectory || !sessionId || !batchId || typeof globalDirectory.db?.prepare !== 'function') return 0;
    try {
        const result = globalDirectory.db.prepare(
            `DELETE FROM session_contacts
             WHERE session_id = ? AND source_type = 'agenda'
               AND (sync_batch_id IS NULL OR sync_batch_id != ?)`
        ).run(sessionId, batchId);
        return result.changes || 0;
    } catch (_) {
        return 0;
    }
}

/**
 * Captura de agenda completa (uma instância/sessão por vez). Mantém o UUID do
 * lote e os nomes já observados, para que reenvios idênticos do Baileys não
 * recriem registros nem apaguem o lote em andamento.
 *
 * `ingest(partialContacts)` recebe os contatos válidos; o primeiro contato de
 * uma nova instância descarta a agenda antiga da mesma sessão.
 */
function createFullAgendaSession() {
    let batchId = null;
    const names = new Map();
    return {
        get batchId() { return batchId; },
        get names() { return names; },
        ingest(globalDirectory, sessionId, contacts) {
            const valid = (Array.isArray(contacts) ? contacts : []).filter((c) => c?.id && c.name);
            for (const contact of valid) names.set(String(contact.id), contact.name);
            if (!names.size) return { written: 0, reconciled: 0 };
            if (!batchId) {
                batchId = randomUUID();
                purgeStaleSessionAgenda(globalDirectory, sessionId, batchId);
            }
            const payload = Array.from(names, ([id, name]) => ({ id, name, syncBatchId: batchId }));
            const result = reconcileFullSync(globalDirectory, sessionId, payload, (contact, batch) => {
                globalDirectory.upsertIdentity({
                    phone: contact.id,
                    addressbookName: contact.name,
                    sourceSession: sessionId,
                    sourceType: 'agenda',
                    ttlDays: 30,
                    syncBatchId: batch
                });
                return true;
            });
            return result;
        },
        reset() {
            batchId = null;
            names.clear();
        }
    };
}

/**
 * Salva o pushName do REMETENTE (`store.contacts[].notify` + fatos globais).
 * Fase 4: `fromMe=true` carrega o pushName do DONO da conta — não grava nome no
 * destinatário. O nome do dono também nunca é gravado em terceiros.
 * `helpers` injeta `isIgnoredJid`/`indexLidPair`/`extractVcards`/`mergePushName`
 * (um único caminho de escrita; sem import de `contacts.js` → sem ciclo).
 */
function rememberPushName(store, msg, options = {}, helpers = {}) {
    const remoteJid = msg?.key?.remoteJid || '';
    if (!remoteJid || helpers.isIgnoredJid?.(remoteJid)) return false;

    const fromMe = msg?.key?.fromMe === true;
    const candidates = remoteJid.endsWith('@g.us')
        ? [msg.key?.participant, msg.key?.participantAlt]
        : [remoteJid, msg.key?.remoteJidAlt];

    const { phoneJid, lidJid } = helpers.indexLidPair
        ? helpers.indexLidPair(candidates)
        : { phoneJid: null, lidJid: null };

    if (msg?.message && typeof helpers.extractVcards === 'function') {
        helpers.extractVcards(msg.message, store);
    }

    // BLOQUEIO fromMe: pushName é do dono da conta, nunca do destinatário.
    if (fromMe) return false;

    const rawPushName = typeof msg?.pushName === 'string' ? msg.pushName.trim() : '';
    const rawVerifiedBiz = typeof msg?.verifiedBizName === 'string' ? msg.verifiedBizName.trim() : '';
    const pushName = sanitizeContactName(rawPushName) || '';
    const verifiedBizName = sanitizeContactName(rawVerifiedBiz) || '';
    if (!pushName && !verifiedBizName) return false;
    if (!phoneJid && !lidJid) return false;

    const cleanPhone = canonicalizePhoneE164(phoneJid)
        || (lidJid ? helpers.resolvePhoneFromLid?.(lidJid)?.phone || null : null);
    const self = getSessionSelf(store, helpers.sock);
    const contaminated = isSelfContamination({
        targetPhone: cleanPhone,
        candidateName: pushName || verifiedBizName,
        sessionOwnPhone: self.sessionOwnPhone,
        sessionOwnName: self.sessionOwnName
    });
    if (contaminated) {
        if (lidJid && cleanPhone) helpers.recordLidMapping?.(lidJid, cleanPhone);
        return false;
    }

    if (typeof helpers.mergePushName !== 'function') return false;
    return helpers.mergePushName(store, {
        remoteJid: cleanPhone ? `${cleanPhone}@s.whatsapp.net` : phoneJid,
        lidJid,
        cleanPhone,
        pushName,
        verifiedBizName,
        silent: options.silent === true
    }) === true;
}

module.exports = {
    VCARD_BLOCK,
    MAX_UNFOLD_DEPTH,
    parseVcardBlock,
    parseVcardsFromMessage,
    persistVcardCapture,
    collectVcardsFromMessage,
    getSessionSelf,
    reconcileFullSync,
    createFullAgendaSession,
    purgeStaleSessionAgenda,
    rememberPushName
};
