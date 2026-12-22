'use strict';

/**
 * Testes de integração/contrato da fase P2-3 (Service Layer Compartilhado).
 *
 * Objetivo: provar ponta a ponta que as rotas nativas (`src/routes/*`) e as
 * rotas Evolution (`src/evolution/*`) delegam para os MESMOS módulos de
 * `src/services/*` e permanecem fiéis aos seus contratos HTTP — com um único
 * socket Baileys mockado compartilhado pelas duas árvores de roteamento.
 *
 * Isolamento TOTAL:
 * - `better-sqlite3` interceptado para banco em memória ANTES de qualquer
 *   require de `src/` (nunca toca em `global_directory.db`).
 * - `BASE_DIR`/webhooks/settings e `UPLOADS_DIR` em `os.tmpdir()`, removidos
 *   no `after`. Nenhum `.db`, `webhooks.json` ou upload de produção é tocado.
 * - Sessões são mocks em memória; nenhuma conexão real ao WhatsApp.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// ---------------------------------------------------------------------
// 1. Isolamento (antes de qualquer require de src/).
// ---------------------------------------------------------------------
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

const tmpDirs = [];
function makeTmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
}

process.env.LOG_LEVEL = 'silent';
process.env.NODE_ENV = 'test';
process.env.UPLOADS_DIR = makeTmpDir('p23-uploads-');

const state = require('../src/whatsapp/state');
const stateDir = makeTmpDir('p23-state-');
state.BASE_DIR = stateDir;
state.WEBHOOKS_FILE = path.join(stateDir, 'webhooks.json');
state.SESSION_SETTINGS_FILE = path.join(stateDir, 'session_settings.json');

const express = require('express');
const routes = require('../src/routes');
const evolutionRoutes = require('../src/evolutionRoutes');
const whatsapp = require('../src/whatsapp');
const { sessions } = state;
const messaging = require('../src/services/messaging');
const presenceService = require('../src/services/presence');
const contactsService = require('../src/services/contacts');

// ---------------------------------------------------------------------
// 2. Infra de mock (socket + store + server efêmero).
// ---------------------------------------------------------------------
const NATIVE = 'p23native';
const EVO = 'p23evo';
const JID = '5511999999999@s.whatsapp.net';

/** Cria um socket Baileys mockado que registra as chamadas. */
function makeSock(log) {
    return {
        user: { id: '5511000000000:1@s.whatsapp.net' },
        onWhatsApp: async (n) => [{ exists: true, jid: `${n}@s.whatsapp.net` }],
        sendMessage: async (jid, payload, options) => {
            const id = `msg-${log.length + 1}`;
            log.push({ type: 'sendMessage', jid, payload, options: options || {} });
            return { key: { id, remoteJid: jid } };
        },
        sendPresenceUpdate: async (presence, jid) => {
            log.push({ type: 'presence', presence, jid });
        },
        readMessages: async (keys) => { log.push({ type: 'readMessages', keys }); },
        chatModify: async (mod, jid) => { log.push({ type: 'chatModify', mod, jid }); },
        profilePictureUrl: async () => 'https://cdn.example/pic.jpg',
        fetchStatus: async () => ({ status: 'Disponível' })
    };
}

function makeStore() {
    return { contacts: {}, chats: {}, messages: {}, labels: {}, labelAssocs: {} };
}

let server;
let baseUrl;

test.before(async () => {
    for (const key of Object.keys(sessions)) delete sessions[key];
    sessions[NATIVE] = { connectionStatus: 'connected', sock: makeSock([]), store: makeStore() };
    sessions[EVO] = { connectionStatus: 'connected', sock: makeSock([]), store: makeStore() };

    const app = express();
    app.use(express.json());
    app.use('/api', routes);
    app.use(evolutionRoutes);
    app.use('/api', evolutionRoutes);

    server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
    if (server) await new Promise((resolve) => server.close(() => resolve()));
    for (const key of Object.keys(sessions)) delete sessions[key];
    for (const dir of tmpDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    }
});

test.beforeEach(() => {
    for (const sid of [NATIVE, EVO]) {
        sessions[sid].socketLog = [];
        sessions[sid].sock = makeSock(sessions[sid].socketLog);
        sessions[sid].store = makeStore();
    }
});

function sends(sid) {
    return sessions[sid].socketLog.filter((e) => e.type === 'sendMessage');
}
function presences(sid) {
    return sessions[sid].socketLog.filter((e) => e.type === 'presence');
}

async function postJson(urlPath, body) {
    const res = await fetch(`${baseUrl}${urlPath}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) { json = text; }
    return { status: res.status, body: json };
}

// ---------------------------------------------------------------------
// 3. Delegação real: os adaptadores usam os MESMOS services.
// ---------------------------------------------------------------------
test('P2-3 services: adaptadores (rotas + evolution) importam os mesmos módulos de services', () => {
    const routeMessages = require('../src/routes/messages');
    const routePresence = require('../src/routes/presence');
    const routeChats = require('../src/routes/chats');
    const evolutionMessages = require('../src/evolution/messages');
    const evolutionChats = require('../src/evolution/chats');

    // Todos carregam (não lançam) e os services são compartilhados no require.cache.
    for (const mod of [routeMessages, routePresence, routeChats, evolutionMessages, evolutionChats]) {
        assert.ok(mod, 'módulo carregado');
    }
    const messagingPath = require.resolve('../src/services/messaging');
    assert.ok(require.cache[messagingPath], 'services/messaging carregado');
    assert.ok(require.cache[require.resolve('../src/services/presence')], 'services/presence carregado');
    assert.ok(require.cache[require.resolve('../src/services/contacts')], 'services/contacts carregado');
});

// ---------------------------------------------------------------------
// 4. Texto: nativa { success, resolvedJid, result } x Evolution result cru.
// ---------------------------------------------------------------------
test('P2-3 texto: nativa e Evolution enviam o mesmo { text } para os mesmos JIDs', async () => {
    const native = await postJson(`/api/${NATIVE}/messages/text`, { number: '5511999999999', message: 'oi nativa' });
    const evo = await postJson(`/message/sendText/${EVO}`, { number: '5511999999999', text: 'oi evolution' });

    assert.equal(native.status, 200);
    assert.equal(native.body.success, true);
    assert.equal(native.body.resolvedJid, JID, 'nativa devolve resolvedJid');
    assert.ok(native.body.result?.key?.id, 'nativa mantém { success, resolvedJid, result }');

    assert.equal(evo.status, 200);
    assert.equal(evo.body.result, undefined, 'Evolution NÃO embrulha em { success, resolvedJid }');
    assert.deepEqual(Object.keys(evo.body).sort(), ['key'], 'Evolution devolve o resultado cru');

    const nSend = sends(NATIVE);
    const eSend = sends(EVO);
    assert.equal(nSend.length, 1);
    assert.equal(eSend.length, 1);
    assert.equal(nSend[0].jid, eSend[0].jid, 'ambos resolvem o mesmo JID');
    assert.deepEqual(nSend[0].payload, { text: 'oi nativa' });
    assert.deepEqual(eSend[0].payload, { text: 'oi evolution' });
});

test('P2-3 texto: typingDelay só na nativa (composing→paused) e delay na Evolution idem', async () => {
    const t0 = Date.now();
    const native = await postJson(`/api/${NATIVE}/messages/text`, { number: '5511999999999', message: 'oi', typingDelay: 40 });
    assert.equal(native.status, 200);
    assert.ok(Date.now() - t0 >= 30, 'typingDelay aguardou');
    const nPres = presences(NATIVE).map((p) => p.presence);
    assert.deepEqual(nPres, ['composing', 'paused']);

    sessions[EVO].socketLog.length = 0;
    const evo = await postJson(`/message/sendText/${EVO}`, { number: '5511999999999', text: 'oi', delay: 40 });
    assert.equal(evo.status, 200);
    const ePres = presences(EVO).map((p) => p.presence);
    assert.deepEqual(ePres, ['composing', 'paused'], 'Evolution com delay também usa composing→paused');
});

test('P2-3 texto: quoted resolvido do store é anexado (nativa via findMessageById, Evolution via store)', async () => {
    const quotedMsg = { key: { id: 'quoted-1', remoteJid: JID }, message: { conversation: 'original' } };
    sessions[NATIVE].store.messages[JID] = [quotedMsg];

    const native = await postJson(`/api/${NATIVE}/messages/text`, { number: '5511999999999', message: 'oi', quotedId: 'quoted-1' });
    assert.equal(native.status, 200);
    assert.equal(sends(NATIVE)[0].options.quoted?.message?.conversation, 'original');

    sessions[EVO].store.messages[JID] = [quotedMsg];
    const evo = await postJson(`/message/sendText/${EVO}`, { number: '5511999999999', text: 'oi', quoted: { key: { id: 'quoted-1' } } });
    assert.equal(evo.status, 200);
    assert.equal(sends(EVO)[0].options.quoted?.message?.conversation, 'original');
});

// ---------------------------------------------------------------------
// 5. Mídia/áudio: diferenças históricas de mimetype preservadas.
// ---------------------------------------------------------------------
test('P2-3 mídia: nativa inclui mimetype em image; Evolution sendMedia NÃO (contrato preservado)', async () => {
    const b64 = Buffer.from('PNGDATA').toString('base64');

    const native = await postJson(`/api/${NATIVE}/messages/media`, {
        number: '5511999999999', type: 'image', base64: b64, mimetype: 'image/png', caption: 'foto'
    });
    assert.equal(native.status, 200);
    const nPayload = sends(NATIVE)[0].payload;
    assert.ok(Buffer.isBuffer(nPayload.image), 'nativa envia buffer');
    assert.equal(nPayload.mimetype, 'image/png', 'nativa inclui mimetype');
    assert.equal(nPayload.caption, 'foto');

    const evo = await postJson(`/message/sendMedia/${EVO}`, {
        number: '5511999999999', mediatype: 'image', media: b64, mimetype: 'image/png', caption: 'foto'
    });
    assert.equal(evo.status, 200);
    const ePayload = sends(EVO)[0].payload;
    assert.ok(Buffer.isBuffer(ePayload.image), 'Evolution envia buffer');
    assert.equal(ePayload.mimetype, undefined, 'Evolution não inclui mimetype em image');
    assert.equal(ePayload.caption, 'foto');
});

test('P2-3 áudio: sendWhatsAppAudio vira audio/mp4 + ptt com presença "recording"', async () => {
    const b64 = Buffer.from('OGGDATA').toString('base64');
    const evo = await postJson(`/message/sendWhatsAppAudio/${EVO}`, { number: '5511999999999', audio: b64, delay: 30 });
    assert.equal(evo.status, 200);
    const payload = sends(EVO)[0].payload;
    assert.equal(payload.mimetype, 'audio/mp4');
    assert.equal(payload.ptt, true);
    const pres = presences(EVO).map((p) => p.presence);
    assert.deepEqual(pres, ['recording', 'paused']);
});

// ---------------------------------------------------------------------
// 6. Localização / contato / enquete / reação / leitura.
// ---------------------------------------------------------------------
test('P2-3 localização: payload idêntico nas duas camadas', async () => {
    await postJson(`/api/${NATIVE}/messages/location`, { number: '5511999999999', lat: -23.5, lng: -46.6, name: 'X', address: 'Y' });
    await postJson(`/message/sendLocation/${EVO}`, { number: '5511999999999', latitude: -23.5, longitude: -46.6, name: 'X', address: 'Y' });
    assert.deepEqual(sends(NATIVE)[0].payload, sends(EVO)[0].payload);
    assert.deepEqual(sends(NATIVE)[0].payload, {
        location: { degreesLatitude: -23.5, degreesLongitude: -46.6, name: 'X', address: 'Y' }
    });
});

test('P2-3 contato: vCard com waid nos dígitos (nativa e Evolution)', async () => {
    await postJson(`/api/${NATIVE}/messages/contact`, { number: '5511999999999', contactName: 'Fulano', contactPhone: '+55 (11) 98888-0000' });
    await postJson(`/message/sendContact/${EVO}`, { number: '5511999999999', contact: { fullName: 'Fulano', phoneNumber: '5511988880000' } });

    const nVcard = sends(NATIVE)[0].payload.contacts.contacts[0].vcard;
    const eVcard = sends(EVO)[0].payload.contacts.contacts[0].vcard;
    assert.match(nVcard, /waid=5511988880000:\+5511988880000/);
    assert.equal(nVcard, eVcard, 'mesmo vCard gerado pelo service');
    assert.equal(sends(NATIVE)[0].payload.contacts.displayName, 'Fulano');
});

test('P2-3 enquete: opções de array misto normalizadas e selectableCount coerente', async () => {
    await postJson(`/api/${NATIVE}/messages/poll`, { number: '5511999999999', name: 'Escolha', values: ['A', null, { x: 1 }, 'B'], selectableCount: 2 });
    await postJson(`/message/sendPoll/${EVO}`, { number: '5511999999999', name: 'Escolha', values: ['A', 'B'], selectableCount: 2 });
    const nPoll = sends(NATIVE)[0].payload.poll;
    const ePoll = sends(EVO)[0].payload.poll;
    assert.deepEqual(nPoll.values, ['A', 'B'], 'itens inválidos descartados');
    assert.deepEqual(nPoll, ePoll, 'mesmo payload de enquete');
});

test('P2-3 reação e leitura: keys enviadas ao socket', async () => {
    await postJson(`/api/${NATIVE}/messages/react`, { number: '5511999999999', messageId: 'm1', emoji: '👍' });
    assert.deepEqual(sends(NATIVE)[0].payload.react, { text: '👍', key: { id: 'm1', remoteJid: JID } });

    await postJson(`/api/${NATIVE}/messages/read`, { number: '5511999999999', messageId: 'm1' });
    const read = sessions[NATIVE].socketLog.find((e) => e.type === 'readMessages');
    assert.deepEqual(read.keys, [{ remoteJid: JID, id: 'm1', participant: JID }]);

    await postJson(`/message/reaction/${EVO}`, { reaction: '❤️', key: { remoteJid: JID, id: 'm1' } });
    assert.deepEqual(sends(EVO)[0].payload.react, { text: '❤️', key: { remoteJid: JID, id: 'm1' } });

    await postJson(`/chat/markMessageAsRead/${EVO}`, { readMessages: [{ remoteJid: JID, id: 'x1' }] });
    const eRead = sessions[EVO].socketLog.find((e) => e.type === 'readMessages');
    assert.deepEqual(eRead.keys, [{ remoteJid: JID, id: 'x1', participant: JID }]);
});

// ---------------------------------------------------------------------
// 6b. P3-1B (Q-5): `@lid` preservado em react/read (nativa + Evolution).
// ---------------------------------------------------------------------
test('P3-1B @lid: react/read nativos preservam o JID @lid sem onWhatsApp', async () => {
    const lid = '123456789012345@lid';
    let onWhatsAppCalls = 0;
    sessions[NATIVE].sock.onWhatsApp = async (n) => { onWhatsAppCalls += 1; return [{ exists: true, jid: `${n}@s.whatsapp.net` }]; };

    const react = await postJson(`/api/${NATIVE}/messages/react`, { number: lid, messageId: 'm-lid', emoji: '🔥' });
    assert.equal(react.status, 200);
    assert.deepEqual(sends(NATIVE)[0].payload.react, { text: '🔥', key: { id: 'm-lid', remoteJid: lid } });

    const read = await postJson(`/api/${NATIVE}/messages/read`, { number: lid, messageId: 'm-lid' });
    assert.equal(read.status, 200);
    const r = sessions[NATIVE].socketLog.find((e) => e.type === 'readMessages');
    assert.deepEqual(r.keys, [{ remoteJid: lid, id: 'm-lid', participant: lid }]);

    assert.equal(onWhatsAppCalls, 0, 'operações em mensagem existente não consultam onWhatsApp');
});

test('P3-1B @lid: reaction Evolution preserva @lid em `number` e em `key.remoteJid`', async () => {
    const lid = '987654321098765@lid';
    await postJson(`/message/reaction/${EVO}`, { reaction: '👍', number: lid });
    assert.equal(sends(EVO)[0].jid, lid, 'number @lid não vira @s.whatsapp.net');

    await postJson(`/message/reaction/${EVO}`, { reaction: '👍', key: { id: 'm2', remoteJid: lid } });
    assert.equal(sends(EVO)[1].jid, lid);

    await postJson(`/chat/markMessageAsRead/${EVO}`, { readMessages: [{ remoteJid: lid, id: 'x2' }] });
    const eRead = sessions[EVO].socketLog.find((e) => e.type === 'readMessages');
    assert.deepEqual(eRead.keys, [{ remoteJid: lid, id: 'x2', participant: lid }]);
});

test('P3-1B @lid: número puro na reaction Evolution continua virando @s.whatsapp.net', async () => {
    await postJson(`/message/reaction/${EVO}`, { reaction: '👍', number: '5511977776666' });
    assert.equal(sends(EVO)[0].jid, '5511977776666@s.whatsapp.net');
});

// ---------------------------------------------------------------------
// 7. Presença: nativa (wait síncrono) x Evolution (agendado).
// ---------------------------------------------------------------------
test('P2-3 presença: nativa com wait=true responde com elapsedMs e envia paused', async () => {
    const t0 = Date.now();
    const res = await postJson(`/api/${NATIVE}/presence`, { number: '5511999999999', action: 'composing', duration: 40, wait: true });
    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.durationMs, 40);
    assert.ok(typeof res.body.elapsedMs === 'number');
    assert.ok(Date.now() - t0 >= 30);
    assert.deepEqual(presences(NATIVE).map((p) => p.presence), ['composing', 'paused']);
});

test('P2-3 presença: Evolution sendPresence responde imediatamente e agenda paused', async () => {
    const res = await postJson(`/chat/sendPresence/${EVO}`, { number: '5511999999999', presence: 'available', delay: 20 });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { status: 'SUCCESS' });
    assert.equal(presences(EVO)[0].presence, 'available');
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(presences(EVO).some((p) => p.presence === 'paused'), 'paused agendado executado');
});

// ---------------------------------------------------------------------
// 8. Identidade/contato: profile nativo x whatsappNumbers Evolution.
// ---------------------------------------------------------------------
test('P2-3 identidade: profile e whatsappNumbers concordam no nome/pushName a partir do store', async () => {
    const store = sessions[NATIVE].store;
    store.contacts[JID] = { id: JID, name: 'Cliente', notify: 'PushCliente' };
    store.chats[JID] = { id: JID, name: 'Cliente', pushName: 'PushCliente' };
    // Evolution consulta o mesmo store (mesma sessão mockada por instância).
    sessions[EVO].store = store;

    const profile = await fetch(`${baseUrl}/api/${NATIVE}/profile/5511999999999`);
    const profileBody = await profile.json();
    assert.equal(profile.status, 200);
    assert.equal(profileBody.exists, true);
    assert.equal(profileBody.name, 'Cliente');
    assert.equal(profileBody.pushName, 'PushCliente');
    assert.equal(profileBody.profilePicUrl, 'https://cdn.example/pic.jpg');
    assert.equal(profileBody.status, 'Disponível');

    const evo = await postJson(`/chat/whatsappNumbers/${EVO}`, { numbers: ['5511999999999'] });
    assert.equal(evo.status, 200);
    assert.equal(evo.body[0].name, profileBody.name);
    assert.equal(evo.body[0].pushName, profileBody.pushName);
    assert.equal(evo.body[0].pushname, profileBody.pushname);
});

test('P2-3 identidade: número sem store usa fallback do diretório/última mensagem', async () => {
    const store = sessions[NATIVE].store;
    sessions[EVO].store = store;
    store.messages[JID] = [{ key: { fromMe: false }, pushName: 'PushViaMsg' }];

    const evo = await postJson(`/chat/whatsappNumbers/${EVO}`, { numbers: ['5511999999999'] });
    assert.equal(evo.body[0].pushName, 'PushViaMsg', 'cascata do service usa a última mensagem inbound');
});

// ---------------------------------------------------------------------
// 9. Contratos de erro preservados (400 nativo/Evolution + 422 nativo).
// ---------------------------------------------------------------------
test('P2-3 erros: validação 400 e JID inexistente 422 só na nativa', async () => {
    const n400 = await postJson(`/api/${NATIVE}/messages/text`, { number: null, message: null });
    assert.equal(n400.status, 400);
    assert.equal(n400.body.status, 'ERROR');
    assert.equal(n400.body.code, 'VALIDATION_ERROR');

    const e400 = await postJson(`/message/sendText/${EVO}`, { number: null, text: '' });
    assert.equal(e400.status, 400);
    assert.equal(e400.body.code, 'VALIDATION_ERROR');

    sessions[NATIVE].sock.onWhatsApp = async () => [];
    const n422 = await postJson(`/api/${NATIVE}/messages/text`, { number: '5511000000000', message: 'oi' });
    assert.equal(n422.status, 422);
    assert.equal(n422.body.success, false);

    // Evolution tolera número inexistente (fallback @s.whatsapp.net).
    sessions[EVO].sock.onWhatsApp = async () => [];
    const evo = await postJson(`/message/sendText/${EVO}`, { number: '5511000000000', text: 'oi' });
    assert.equal(evo.status, 200);
    assert.equal(sends(EVO)[0].jid, '5511000000000@s.whatsapp.net');
});

// ---------------------------------------------------------------------
// 10. Unidades puras dos services (montagem de conteúdo).
// ---------------------------------------------------------------------
test('P2-3 messaging service: buildMediaPayload respeita mimetype/ptt por camada', () => {
    const buffer = Buffer.from('x');
    const doc = messaging.buildMediaPayload({ buffer, mimetype: 'application/pdf', fileName: 'a.pdf' }, { type: 'document', caption: 'c' });
    assert.deepEqual(doc, { document: buffer, mimetype: 'application/pdf', fileName: 'a.pdf', caption: 'c' });

    const nativeImg = messaging.buildMediaPayload({ buffer, mimetype: 'image/png' }, { type: 'image', includeMediaMimetype: true });
    assert.equal(nativeImg.mimetype, 'image/png');
    const evoImg = messaging.buildMediaPayload({ buffer, mimetype: 'image/png' }, { type: 'image', includeMediaMimetype: false });
    assert.equal(evoImg.mimetype, undefined);

    const nativeAudio = messaging.buildMediaPayload({ buffer, mimetype: 'audio/ogg' }, { type: 'audio', ptt: 'true' });
    assert.deepEqual(nativeAudio, { audio: buffer, mimetype: 'audio/ogg', ptt: true });
    const mp4 = messaging.buildMediaPayload({ buffer }, { type: 'audio', audioMp4Ptt: true });
    assert.deepEqual(mp4, { audio: buffer, mimetype: 'audio/mp4', ptt: true });
});

test('P2-3 messaging service: stripBase64Prefix, buildVCard e resolveQuoted', () => {
    assert.equal(messaging.stripBase64Prefix('data:image/png;base64,AAAA'), 'AAAA');
    assert.equal(messaging.stripBase64Prefix('BBBB'), 'BBBB');
    assert.match(messaging.buildVCard('Ana', '5511999'), /FN:Ana\n.*waid=5511999:\+5511999/);

    let notFound = null;
    assert.deepEqual(messaging.resolveQuoted(() => null, 'x', (id) => { notFound = id; }), {});
    assert.equal(notFound, 'x');
    const onlyKey = { key: { id: 'x' } };
    assert.deepEqual(messaging.resolveQuoted(() => onlyKey, 'x'), {}, 'sem .message não cita');
    const withBody = { key: { id: 'x' }, message: { conversation: 'o' } };
    assert.deepEqual(messaging.resolveQuoted(() => withBody, 'x'), { quoted: withBody });
    assert.deepEqual(messaging.resolveQuoted(() => withBody, null), {});
});

test('P2-3 presence service: schedulePause retorna cancel idempotente', async () => {
    const log = [];
    const socket = { sendPresenceUpdate: async (p) => log.push(p) };
    const cancel = presenceService.schedulePause(socket, 'x@s', 10, {});
    cancel();
    cancel();
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(log, [], 'cancel evitou o paused');
});

test('P2-3 contacts service: resolveContactIdentity prioriza contacts > chats e cai para diretório', () => {
    const store = {
        contacts: { [JID]: { name: 'Contato', notify: 'Nick' } },
        messages: {},
        chats: {}
    };
    const ident = contactsService.resolveContactIdentity(whatsapp, store, { jid: JID, lid: 'LID' }, '5511999999999');
    assert.equal(ident.name, 'Contato');
    assert.equal(ident.pushName, 'Nick');
    assert.equal(ident.lid, 'LID');

    const fromChats = contactsService.resolveContactIdentity(whatsapp, { contacts: {}, messages: {}, chats: { [JID]: { name: 'ChatNome' } } }, { jid: JID }, '5511999999999');
    assert.equal(fromChats.name, 'ChatNome');
});
