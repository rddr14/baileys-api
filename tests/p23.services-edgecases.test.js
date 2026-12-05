'use strict';

/**
 * Testes de casos-limite da fase P2-3 (Service Layer Compartilhado — polimento).
 *
 * Cobrem endurecimento sem alterar contrato HTTP:
 * - `buildVCard`/`sendContact`: sanitização contra injeção/quebra de vCard.
 * - `contacts`/`resolveStorePushName`: fallback por `cleanNumber`.
 * - `presence`: guardas para `socket` nulo/inválido.
 *
 * Isolamento TOTAL: os services são puros (sem I/O). Nenhum `.db`,
 * `webhooks.json`, `session_settings.json`, `labels_*`/`label_assocs_*` ou
 * `uploads/` é lido ou gravado.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.LOG_LEVEL = 'silent';
process.env.NODE_ENV = 'test';

const messaging = require('../src/services/messaging');
const contactsService = require('../src/services/contacts');
const presenceService = require('../src/services/presence');

const JID = '5511999999999@s.whatsapp.net';

/** Socket mínimo que registra o payload enviado. */
function makeSock(log) {
    return {
        sendMessage: async (jid, payload, options) => {
            log.push({ jid, payload, options: options || {} });
            return { key: { id: 'msg-1', remoteJid: jid } };
        },
        sendPresenceUpdate: async (presence, target) => {
            log.push({ presence, target });
        }
    };
}

// ---------------------------------------------------------------------
// 1. buildVCard: sanitização contra injeção/quebra de propriedades.
// ---------------------------------------------------------------------
test('P2-3 edge buildVCard: quebras de linha no nome não injetam propriedades vCard', () => {
    const vcard = messaging.buildVCard('Maria\nTEL:+5511999999999', '5511988880000');
    const lines = vcard.split('\n');
    assert.equal(lines.length, 5, 'vCard 3.0 tem exatamente 5 linhas');
    assert.equal(lines[0], 'BEGIN:VCARD');
    assert.equal(lines[1], 'VERSION:3.0');
    assert.equal(lines[2], 'FN:Maria TEL:+5511999999999');
    assert.equal(lines[3], 'TEL;type=CELL;type=VOICE;waid=5511988880000:+5511988880000');
    assert.equal(lines[4], 'END:VCARD');
    // A sequência injetada não vira uma linha própria (não há linha começando em TEL:).
    assert.equal(lines.filter((l) => /^TEL:/.test(l)).length, 0, 'sem propriedade TEL: injetada');
});

test('P2-3 edge buildVCard: CRLF, CR e LF são normalizados para uma única linha FN', () => {
    const vcard = messaging.buildVCard('Ana\r\nSilva\rSouza\nLima', '5511977776666');
    const lines = vcard.split('\n');
    assert.equal(lines.length, 5, 'apenas 5 linhas válidas');
    assert.equal(lines[2], 'FN:Ana Silva Souza Lima');
    assert.equal(lines.some((l) => /NOTE:|EMAIL:/.test(l)), false, 'nenhuma propriedade extra');
});

test('P2-3 edge buildVCard: tentativa de injetar NOTE/EMAIL/TEL não cria linhas', () => {
    const evil = 'X\nNOTE:segredo\nEMAIL:a@b\nTEL:+5511000000000';
    const vcard = messaging.buildVCard(evil, '5511955554444');
    const injection = vcard.split('\n').filter((l) => /^(NOTE|EMAIL|TEL:)/.test(l));
    assert.deepEqual(injection, [], 'nenhuma propriedade injetada sobrevive');
    assert.equal(vcard.split('\n').length, 5);
});

test('P2-3 edge buildVCard: nome só com espaços/quebras cai no fallback do telefone', () => {
    const vcard = messaging.buildVCard('   \r\n\t  ', '5511944443333');
    const lines = vcard.split('\n');
    assert.equal(lines[2], 'FN:5511944443333', 'FN usa o telefone quando o nome fica vazio');
    assert.match(vcard, /waid=5511944443333:\+5511944443333/);
});

test('P2-3 edge buildVCard: telefone só com dígitos (remove espaços/símbolos)', () => {
    const vcard = messaging.buildVCard('Fulano', '+55 (11) 98888-0000');
    assert.match(vcard, /waid=5511988880000:\+5511988880000/);
});

test('P2-3 edge sanitizeVCardName: remove caracteres de controle e colapsa espaços', () => {
    assert.equal(messaging.sanitizeVCardName('  A\u0000B\u0007C  '), 'A B C');
    assert.equal(messaging.sanitizeVCardName(null), '');
    assert.equal(messaging.sanitizeVCardName(123), '123');
});

// ---------------------------------------------------------------------
// 2. sendContact: sanitiza displayName e tolera contato sem name/fullName.
// ---------------------------------------------------------------------
test('P2-3 edge sendContact: displayName sanitizado e vCard sem injeção', async () => {
    const log = [];
    await messaging.sendContact(makeSock(log), JID, { name: 'João\nTEL:+551100', phone: '5511988887777' });
    const sent = log[0].payload.contacts;
    assert.equal(sent.displayName, 'João TEL:+551100', 'displayName sem quebra de linha');
    assert.equal(sent.contacts[0].vcard.split('\n').length, 5);
});

test('P2-3 edge sendContact: contato sem name/fullName usa defaultDisplayName (contrato preservado)', async () => {
    const log = [];
    await messaging.sendContact(makeSock(log), JID, [{ phoneNumber: '5511988887777' }], { defaultDisplayName: 'Contato' });
    const sent = log[0].payload.contacts;
    assert.equal(sent.displayName, 'Contato', 'fallback histórico mantido');
    assert.match(sent.contacts[0].vcard, /waid=5511988887777:\+5511988887777/);
});

test('P2-3 edge sendContact: itens nulos/inválidos não lançam TypeError', async () => {
    const log = [];
    await messaging.sendContact(makeSock(log), JID, [null, { fullName: 'Ok', wuid: '5511911112222' }], { defaultDisplayName: 'Contato' });
    const sent = log[0].payload.contacts;
    assert.equal(sent.displayName, 'Contato', 'primeiro item nulo → defaultDisplayName');
    assert.equal(sent.contacts.length, 2);
    assert.match(sent.contacts[1].vcard, /FN:Ok/);
    assert.match(sent.contacts[1].vcard, /waid=5511911112222/);
});

// ---------------------------------------------------------------------
// 3. contacts: fallback por cleanNumber em resolveStorePushName/identity.
// ---------------------------------------------------------------------
test('P2-3 edge resolveStorePushName: encontra notify só em contacts[cleanNumber]', () => {
    const store = {
        contacts: {
            // contacts[jid] existe sem notify; contacts[cleanNumber] tem notify.
            [JID]: { id: JID, name: 'SemNick' },
            '5511999999999': { id: '5511999999999', notify: 'NickPorNumero' }
        },
        messages: {},
        chats: {}
    };
    const push = contactsService.resolveStorePushName(store, JID, '5511999999999');
    assert.equal(push, 'NickPorNumero', 'usa o fallback por cleanNumber');
});

test('P2-3 edge resolveStorePushName: contato só em contacts[cleanNumber] (jid ausente)', () => {
    const store = {
        contacts: { '5511999999999': { notify: 'ApenasNumero' } },
        messages: {},
        chats: {}
    };
    assert.equal(contactsService.resolveStorePushName(store, JID, '5511999999999'), 'ApenasNumero');
});

test('P2-3 edge resolveStorePushName: retrocompatível com 2 argumentos (sem cleanNumber)', () => {
    const store = {
        contacts: { [JID]: { notify: 'NickJid' } },
        messages: {},
        chats: {}
    };
    assert.equal(contactsService.resolveStorePushName(store, JID), 'NickJid');
    // Sem notify em jid e sem cleanNumber → cai para a última mensagem inbound.
    const store2 = { contacts: { '5511999999999': { notify: 'SoNumero' } }, messages: { [JID]: [{ key: { fromMe: false }, pushName: 'ViaMsg' }] }, chats: {} };
    assert.equal(contactsService.resolveStorePushName(store2, JID), 'ViaMsg');
});

test('P2-3 edge resolveContactIdentity: pushName do contato em contacts[cleanNumber]', () => {
    const whatsapp = {};
    const store = {
        contacts: { [JID]: { name: 'NomeJid' }, '5511999999999': { notify: 'NickNumero' } },
        messages: {},
        chats: {}
    };
    const ident = contactsService.resolveContactIdentity(whatsapp, store, { jid: JID }, '5511999999999');
    assert.equal(ident.name, 'NomeJid');
    assert.equal(ident.pushName, 'NickNumero');
});

test('P2-3 edge resolveContactIdentity: cleanNumber vazio não quebra o acesso ao store', () => {
    const whatsapp = {};
    const store = { contacts: { [JID]: { name: 'N', notify: 'P' } }, messages: {}, chats: {} };
    const ident = contactsService.resolveContactIdentity(whatsapp, store, { jid: JID }, '');
    assert.equal(ident.name, 'N');
    assert.equal(ident.pushName, 'P');
    // Sem jid e sem número: não lança e devolve campos nulos.
    const empty = contactsService.resolveContactIdentity(whatsapp, { contacts: {} }, {}, null);
    assert.equal(empty.name, null);
    assert.equal(empty.pushName, null);
});

// ---------------------------------------------------------------------
// 4. presence: socket nulo/inválido não lança e não agenda timers.
// ---------------------------------------------------------------------
test('P2-3 edge presence: sendPresence com socket null/{} é no-op sem TypeError', async () => {
    await assert.doesNotReject(() => presenceService.sendPresence(null, JID, 'composing'));
    await assert.doesNotReject(() => presenceService.sendPresence({}, JID, 'composing'));
    await assert.doesNotReject(() => presenceService.sendPresence({ sendPresenceUpdate: 'no' }, JID, 'composing'));
});

test('P2-3 edge presence: schedulePause com socket null/{} devolve cancel no-op sem erro', async () => {
    let errored = false;
    for (const socket of [null, {}]) {
        const cancel = presenceService.schedulePause(socket, JID, 5, { onError: () => { errored = true; } });
        assert.equal(typeof cancel, 'function');
        cancel();
        cancel();
    }
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(errored, false, 'onError nunca dispara com socket inválido');
});

test('P2-3 edge presence: pauseWithDelay com socket null/{} retorna imediatamente', async () => {
    const t0 = Date.now();
    await assert.doesNotReject(() => presenceService.pauseWithDelay(null, JID, 200));
    await assert.doesNotReject(() => presenceService.pauseWithDelay({}, JID, 200));
    assert.ok(Date.now() - t0 < 150, 'não aguarda o delay quando o socket é inválido');
});

test('P2-3 edge presence: canSendPresence reflete a presença de sendPresenceUpdate', () => {
    assert.equal(presenceService.canSendPresence(null), false);
    assert.equal(presenceService.canSendPresence({}), false);
    assert.equal(presenceService.canSendPresence({ sendPresenceUpdate() {} }), true);
});
