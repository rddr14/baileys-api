'use strict';

/**
 * Testes temáticos da Fase 4 — captura-baileys.
 *
 * Isolamento TOTAL: `better-sqlite3` é interceptado no `require.cache` para abrir
 * `:memory:` (o `global_directory.db` real nunca é tocado) e os helpers puros de
 * captura são exercitados sobre stores fake + diretório em memória.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');

// Regra crítica: injeta o driver em memória ANTES de qualquer módulo do diretório.
const BetterSqlite3 = require('better-sqlite3');
const sqliteEntry = require.resolve('better-sqlite3');

function InMemoryDatabase() {
    return new BetterSqlite3(':memory:');
}
InMemoryDatabase.prototype = BetterSqlite3.prototype;

require.cache[sqliteEntry] = {
    id: sqliteEntry,
    filename: sqliteEntry,
    loaded: true,
    exports: InMemoryDatabase
};

const globalDirectory = require('../../src/globalDirectory');
const contactCapture = require('../../src/whatsapp/contactCapture');
const contactsModule = require('../../src/whatsapp/contacts');
const storeModule = require('../../src/whatsapp/store');
const { canonicalizePhoneE164 } = require('../../src/directoryPhone');
const { db } = globalDirectory;

const SESSION = 'session_alpha';
const OWN_USER = {
    id: '5561999990000:12@s.whatsapp.net',
    name: 'Alpha'
};

// Helpers -------------------------------------------------------------

function resetDb() {
    for (const table of ['session_contacts', 'lid_pn_map', 'identities']) {
        db.prepare(`DELETE FROM ${table}`).run();
    }
}

// Store mínimo aceito por `store.bind` (sem authDb: nada é persistido em disco).
function makeStore(sessionId = SESSION) {
    const store = storeModule.createStore(sessionId, null);
    store.sock = { user: OWN_USER };
    return store;
}

function sessionRow(sessionId, phone) {
    const norm = canonicalizePhoneE164(phone);
    return db
        .prepare(`SELECT * FROM session_contacts WHERE session_id = ? AND phone_e164 = ?`)
        .get(sessionId, norm) || null;
}

function identityRow(phone) {
    const norm = canonicalizePhoneE164(phone);
    return db.prepare(`SELECT * FROM identities WHERE phone_e164 = ?`).get(norm) || null;
}

test.beforeEach(() => resetDb());
test.after(() => globalDirectory.closeGlobalDirectory());

// ---------------------------------------------------------------------
// 1. fromMe: pushName do dono não vaza para o destinatário.
// ---------------------------------------------------------------------
test('F4 fromMe: mensagem fromMe não grava pushName do dono no destinatário', () => {
    const store = makeStore();
    const target = '5561988887777@s.whatsapp.net';
    contactCapture.reconcileFullSync(globalDirectory, SESSION, [
        { id: target, name: 'Destinatario Alvo' }
    ], (contact, syncBatchId) => {
        globalDirectory.upsertIdentity({
            phone: contact.id,
            addressbookName: contact.name,
            sourceSession: SESSION,
            sourceType: 'agenda',
            ttlDays: 30,
            syncBatchId
        });
        return true;
    });

    const result = contactsModule.rememberPushName(store, {
        key: { remoteJid: target, fromMe: true, id: 'ABC' },
        pushName: 'Alpha',
        message: { conversation: 'oi' }
    });
    assert.equal(result, false);
    const row = sessionRow(SESSION, target);
    assert.equal(row.addressbook_name, 'Destinatario Alvo');
    // `notify` (pushName) não foi gravado no destinatário nem em `identities`.
    assert.equal(identityRow(target).push_name, null);
    assert.equal(store.contacts[target]?.notify, undefined);
});

test('F4 fromMe: mergeContact com fromMe ignora notify e preserva o nome de agenda', () => {
    const store = makeStore();
    const target = '5561977776666';
    contactsModule.mergeContact(store, {
        id: `${target}@s.whatsapp.net`,
        name: 'Contato Real',
        notify: 'Alpha'
    }, { fromMe: true });
    const row = sessionRow(SESSION, target);
    assert.equal(row.addressbook_name, 'Contato Real');
    assert.equal(identityRow(target).push_name, null);
    assert.equal(store.contacts[`${target}@s.whatsapp.net`]?.notify, undefined);
});

// ---------------------------------------------------------------------
// 2. Auto-contaminação: nome da sessão em número terceiro.
// ---------------------------------------------------------------------
test('F4 auto-contaminação: nome do dono não é gravado em contato terceiro', () => {
    const store = makeStore();
    const target = '5511955554444';
    contactsModule.mergeContact(store, {
        id: `${target}@s.whatsapp.net`,
        name: '  aLPHA ',
        notify: 'Alpha'
    });
    assert.equal(sessionRow(SESSION, target), null, 'nada de agenda contaminada');

    const changed = contactsModule.rememberPushName(store, {
        key: { remoteJid: `${target}@s.whatsapp.net`, fromMe: false, id: 'M1' },
        pushName: 'Alpha'
    });
    assert.equal(changed, false);
    assert.equal(sessionRow(SESSION, target), null);
    assert.equal(identityRow(target)?.push_name, null);
});

test('F4 auto-contaminação: nome próprio no número da própria sessão é permitido', () => {
    const store = makeStore();
    const own = '5561999990000';
    contactsModule.mergeContact(store, { id: `${own}@s.whatsapp.net`, name: 'Alpha' });
    assert.equal(sessionRow(SESSION, own).addressbook_name, 'Alpha');
});

// ---------------------------------------------------------------------
// 3. vCard: FN pareado ao telefone interno (nunca remoteJid).
// ---------------------------------------------------------------------
test('F4 vcard: grava apenas no waid interno e ignora o remoteJid do chat', () => {
    const remoteJid = '5561900001111@s.whatsapp.net';
    const vcardPhone = '5561922223333';
    contactCapture.reconcileFullSync(globalDirectory, SESSION, [
        { id: remoteJid, name: 'Nome Do Chat' }
    ], (contact, syncBatchId) => {
        globalDirectory.upsertIdentity({
            phone: contact.id,
            addressbookName: contact.name,
            sourceSession: SESSION,
            sourceType: 'agenda',
            ttlDays: 30,
            syncBatchId
        });
        return true;
    });

    const written = contactCapture.collectVcardsFromMessage(globalDirectory, {
        contactMessage: {
            displayName: 'Chamada Do VCard',
            vcard: [
                'BEGIN:VCARD',
                'VERSION:3.0',
                `FN:Agenda Interna ${vcardPhone}`,
                'FN:Nome Interno',
                `item1.TEL;waid=${vcardPhone}:+55 61 92222-3333`,
                'END:VCARD'
            ].join('\r\n')
        }
    }, { sessionId: SESSION, sessionOwnPhone: '5561999990000', sessionOwnName: 'Alpha' });

    assert.deepEqual(written, [vcardPhone]);
    assert.equal(sessionRow(SESSION, vcardPhone).addressbook_name, 'Agenda Interna 5561922223333');
    assert.equal(sessionRow(SESSION, vcardPhone).source_type, 'vcard');
    // O chat remetente permanece com o nome da agenda, sem herdar o vCard.
    assert.equal(sessionRow(SESSION, remoteJid).addressbook_name, 'Nome Do Chat');
    assert.equal(sessionRow(SESSION, remoteJid).source_type, 'agenda');
    // vCard nunca reescreve `push_name` global.
    assert.equal(identityRow(vcardPhone).push_name, null);
});

test('F4 vcard: TEL interno sem waid usa o telefone do seu próprio bloco', () => {
    const parsed = contactCapture.parseVcardsFromMessage({
        contactsArrayMessage: {
            contacts: [
                {
                    displayName: 'Ignorado',
                    vcard: 'BEGIN:VCARD\nVERSION:3.0\nFN:Ana Paula\nTEL;TYPE=CELL:+55 61 93333-4444\nEND:VCARD'
                },
                {
                    displayName: 'Ignorado 2',
                    vcard: 'BEGIN:VCARD\nVERSION:3.0\nFN:Bruno Lima\nitem1.TEL:+55 11 94444-5555\nEND:VCARD'
                }
            ]
        }
    });
    assert.deepEqual(parsed, [
        { phone: '5561933334444', vcardFn: 'Ana Paula' },
        { phone: '5511944445555', vcardFn: 'Bruno Lima' }
    ]);
});

test('F4 vcard: blocos ambíguos (múltiplos telefones) ou sem telefone são descartados', () => {
    const parsed = contactCapture.parseVcardsFromMessage({
        contactsArrayMessage: {
            contacts: [
                {
                    displayName: 'Ambiguo',
                    vcard: [
                        'BEGIN:VCARD',
                        'FN:Ambiguo Mesmo',
                        'TEL;waid=5561911112222:+55 61 91111-2222',
                        'TEL;waid=5561933334444:+55 61 93333-4444',
                        'END:VCARD'
                    ].join('\n')
                },
                {
                    displayName: 'Sem Telefone',
                    vcard: 'BEGIN:VCARD\nFN:Sem Telefone\nEND:VCARD'
                },
                {
                    displayName: 'Parcialmente Valido',
                    vcard: [
                        'BEGIN:VCARD',
                        'FN:Sem Telefone',
                        'END:VCARD',
                        'BEGIN:VCARD',
                        'FN:Valido Explicito',
                        'TEL;waid=5561955556666:+55 61 95555-6666',
                        'END:VCARD'
                    ].join('\r\n')
                }
            ]
        }
    });
    assert.deepEqual(parsed, [{ phone: '5561955556666', vcardFn: 'Valido Explicito' }]);
});

// ---------------------------------------------------------------------
// 4. Sync completo com UUID por lote + reconciliação.
// ---------------------------------------------------------------------
test('F4 sync completo: UUID distinto por lote e contato ausente é removido', () => {
    const store = makeStore();
    const write = (contact, syncBatchId) => {
        contactsModule.mergeContact(store, contact, { syncBatchId });
        return true;
    };
    const first = contactCapture.reconcileFullSync(globalDirectory, SESSION, [
        { id: '5561911110001@s.whatsapp.net', name: 'Celular Um' },
        { id: '5561911110002@s.whatsapp.net', name: 'Celular Dois' }
    ], write);
    const second = contactCapture.reconcileFullSync(globalDirectory, SESSION, [
        { id: '5561911110001@s.whatsapp.net', name: 'Celular Um' }
    ], write);
    assert.notEqual(first.batchId, second.batchId);
    assert.match(first.batchId, /^[0-9a-f-]{36}$/i);
    assert.equal(first.reconciled, 0);
    assert.equal(second.reconciled, 1);
    assert.equal(sessionRow(SESSION, '5561911110001').sync_batch_id, second.batchId);
    assert.equal(sessionRow(SESSION, '5561911110002'), null, 'contato apagado do celular removido');
});

test('F4 sync completo: lote vazio não reconcilia nem apaga nada', () => {
    globalDirectory.upsertSessionContact(SESSION, '5561910101010', {
        addressbookName: 'Agenda Antiga', sourceType: 'agenda'
    });
    const result = contactCapture.reconcileFullSync(globalDirectory, SESSION, [], () => true);
    assert.equal(result.written, 0);
    assert.equal(result.reconciled, 0);
    assert.ok(sessionRow(SESSION, '5561910101010'));
});

test('F4 sync completo: store "session_beta" reconciliado não afeta agenda de "session_alpha"', () => {
    const shared = '5561955550000';
    globalDirectory.upsertSessionContact('session_alpha', shared, {
        addressbookName: 'Contato Alpha', sourceType: 'agenda'
    });
    const store = makeStore('session_beta');
    const write = (contact, syncBatchId) => {
        contactsModule.mergeContact(store, contact, { syncBatchId });
        return true;
    };
    const result = contactCapture.reconcileFullSync(globalDirectory, 'session_beta', [
        { id: `${shared}@s.whatsapp.net`, name: 'Contato Beta' }
    ], write);
    assert.equal(result.written, 1);
    assert.equal(sessionRow('session_beta', shared).addressbook_name, 'Contato Beta');
    assert.ok(sessionRow('session_alpha', shared), 'agenda da outra sessão intacta');

    // Lote seguinte da session_beta remove o contato dela, nunca o da session_alpha.
    const remover = contactCapture.reconcileFullSync(globalDirectory, 'session_beta', [
        { id: '5561966660000@s.whatsapp.net', name: 'Outro Contato' }
    ], (contact, syncBatchId) => {
        contactsModule.mergeContact(store, contact, { syncBatchId });
        return true;
    });
    assert.equal(remover.reconciled, 1);
    assert.equal(sessionRow('session_beta', shared), null);
    assert.equal(sessionRow('session_alpha', shared).addressbook_name, 'Contato Alpha');
});

test('F4 store: contacts.set dispara sync completo com reconciliação', () => {
    globalDirectory.upsertSessionContact(SESSION, '5561990909090', {
        addressbookName: 'Fora Do Celular', sourceType: 'agenda'
    });
    const store = makeStore();
    const ev = new EventEmitter();
    store.bind(ev);
    ev.emit('contacts.set', {
        contacts: [
            { id: '5561911112222@s.whatsapp.net', name: 'Presente' },
            { id: '5561933334444@s.whatsapp.net', name: 'Tambem' }
        ]
    });
    assert.equal(sessionRow(SESSION, '5561911112222').addressbook_name, 'Presente');
    assert.equal(sessionRow(SESSION, '5561990909090'), null, 'ausente no lote foi removido');
    const batchId = sessionRow(SESSION, '5561911112222').sync_batch_id;
    assert.match(batchId, /^[0-9a-f-]{36}$/i);
    assert.equal(randomUUID().length, 36);
});

// ---------------------------------------------------------------------
// 5. Manual: saveContactToWhatsApp grava manual sem expiração.
// ---------------------------------------------------------------------
test('F4 manual: saveContactToWhatsApp grava manual sem expiração na sessão', async () => {
    const state = require('../../src/whatsapp/state');
    const contacts = require('../../src/whatsapp/contacts');
    const sessionId = '__fase4_manual__';
    const calls = [];
    state.sessions[sessionId] = {
        sock: { user: OWN_USER, addOrEditContact: async (jid, payload) => calls.push({ jid, payload }) },
        store: makeStore(sessionId)
    };
    try {
        const phone = '5561866667777';
        const result = await contacts.saveContactToWhatsApp(sessionId, { phone, name: 'Contato Manual' });
        assert.equal(result.success, true);
        assert.equal(calls.length, 1);
        const row = sessionRow(sessionId, phone);
        assert.equal(row.source_type, 'manual');
        assert.equal(row.expires_at, null);
        assert.equal(row.addressbook_name, 'Contato Manual');
    } finally {
        delete state.sessions[sessionId];
    }
});

// ---------------------------------------------------------------------
// 6. Sem colisão de DDD no resolver (session_contacts 61 vs 11).
// ---------------------------------------------------------------------
test('F4 resolver: contato privado de DDD 11 não vaza para número DDD 61', () => {
    const { buildContactResolver } = require('../../src/whatsapp/contactsBatch');
    globalDirectory.upsertSessionContact(SESSION, '5511911112222', {
        addressbookName: 'Contato DDD Onze', sourceType: 'manual'
    });
    const resolver = buildContactResolver(
        ['5561111112222@s.whatsapp.net', '5511911112222@s.whatsapp.net'],
        { sessionId: SESSION }
    );
    assert.equal(resolver.getPushName('5511911112222@c.us'), 'Contato DDD Onze');
    assert.equal(resolver.getPushName('5561111112222@c.us'), null);
    assert.equal(resolver.getIdentity('5561111112222@c.us'), null);
    // Chave "apenas número" (store): o telefone privado exato VENCE o nome global.
    globalDirectory.upsertIdentity({ phone: '5511911112222', sourceSession: SESSION, sourceType: 'agenda' });
    const withStore = buildContactResolver(['5511911112222@s.whatsapp.net'], { sessionId: SESSION });
    assert.equal(withStore.getPushName('5511911112222'), 'Contato DDD Onze');
});
