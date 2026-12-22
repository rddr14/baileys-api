'use strict';

/**
 * Testes de integração da fase P3-3A (M-4, M-5).
 *
 * Cobre as três operações novas, em ambas as camadas, com um único socket
 * Baileys mockado:
 * - editar mensagem (`editMessage`) — nativa `/messages/edit` e Evolution
 *   `/chat/updateMessage`;
 * - apagar para todos (`deleteMessageForEveryone`) — nativa `/messages/delete`
 *   e Evolution `/chat/deleteMessageForEveryone`;
 * - votos de enquete (`getPollVote`) — nativa `/messages/poll-votes` e
 *   Evolution `/message/getPollVote`.
 *
 * Isolamento idêntico ao da P2-3: `better-sqlite3` em memória antes de qualquer
 * require de `src/`; diretórios de estado/uploads em `os.tmpdir()`. Nenhum `.db`,
 * `webhooks.json` ou upload de produção é tocado; nenhuma conexão real.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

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
process.env.UPLOADS_DIR = makeTmpDir('p33-uploads-');

const state = require('../src/whatsapp/state');
const stateDir = makeTmpDir('p33-state-');
state.BASE_DIR = stateDir;
state.WEBHOOKS_FILE = path.join(stateDir, 'webhooks.json');
state.SESSION_SETTINGS_FILE = path.join(stateDir, 'session_settings.json');

const express = require('express');
const routes = require('../src/routes');
const evolutionRoutes = require('../src/evolutionRoutes');
const { sessions } = state;

const NATIVE = 'p33native';
const EVO = 'p33evo';
const JID = '5511999999999@s.whatsapp.net';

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
        readMessages: async (keys) => { log.push({ type: 'readMessages', keys }); }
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
// 2. Editar mensagem (M-4).
// ---------------------------------------------------------------------
test('P3-3A edição: nativa envia { text, edit:key } e devolve { success, result }', async () => {
    const r = await postJson(`/api/${NATIVE}/messages/edit`, { number: '5511999999999', messageId: 'm1', text: 'novo' });
    assert.equal(r.status, 200);
    assert.equal(r.body.success, true);
    assert.ok(r.body.result?.key?.id, 'result é o retorno cru do sendMessage');
    const sent = sends(NATIVE)[0];
    assert.equal(sent.jid, JID);
    assert.deepEqual(sent.payload, { text: 'novo', edit: { id: 'm1', remoteJid: JID, fromMe: true } });
});

test('P3-3A edição: Evolution devolve o resultado cru e aceita key.remoteJid', async () => {
    const r = await postJson(`/chat/updateMessage/${EVO}`, { key: { id: 'm2', remoteJid: JID }, text: 'editado' });
    assert.equal(r.status, 200);
    assert.equal(r.body.success, undefined, 'Evolution NÃO embrulha em { success }');
    assert.ok(r.body.key?.id);
    const sent = sends(EVO)[0];
    assert.equal(sent.jid, JID);
    assert.deepEqual(sent.payload, { text: 'editado', edit: { id: 'm2', remoteJid: JID } });
});

test('P3-3A edição: campos ausentes retornam 400', async () => {
    const native = await postJson(`/api/${NATIVE}/messages/edit`, { number: '5511999999999' });
    assert.equal(native.status, 400);
    const evo = await postJson(`/chat/updateMessage/${EVO}`, { number: '5511999999999', text: 'x' });
    assert.equal(evo.status, 400, 'Evolution exige o id da mensagem');
});

// ---------------------------------------------------------------------
// 3. Apagar para todos (M-4).
// ---------------------------------------------------------------------
test('P3-3A delete: nativa envia { delete:key } e devolve { success, result }', async () => {
    const r = await postJson(`/api/${NATIVE}/messages/delete`, { number: '5511999999999', messageId: 'm3' });
    assert.equal(r.status, 200);
    assert.equal(r.body.success, true);
    const sent = sends(NATIVE)[0];
    assert.equal(sent.jid, JID);
    assert.deepEqual(sent.payload, { delete: { id: 'm3', remoteJid: JID, fromMe: true } });
});

test('P3-3A delete: Evolution devolve o resultado cru', async () => {
    const r = await postJson(`/chat/deleteMessageForEveryone/${EVO}`, { key: { id: 'm4', remoteJid: JID } });
    assert.equal(r.status, 200);
    assert.equal(r.body.success, undefined);
    assert.ok(r.body.key?.id);
    assert.deepEqual(sends(EVO)[0].payload, { delete: { id: 'm4', remoteJid: JID } });
});

test('P3-3A delete: @lid preservado no JID', async () => {
    const lid = '123456789012345@lid';
    const r = await postJson(`/api/${NATIVE}/messages/delete`, { number: lid, messageId: 'm5' });
    assert.equal(r.status, 200);
    assert.equal(sends(NATIVE)[0].jid, lid);
    assert.deepEqual(sends(NATIVE)[0].payload.delete, { id: 'm5', remoteJid: lid, fromMe: true });
});

// ---------------------------------------------------------------------
// 4. Votos de enquete (M-5).
// ---------------------------------------------------------------------
function sha256Name(name) {
    return crypto.createHash('sha256').update(name, 'utf8').digest();
}

function storePoll(sid, messageId, options, updates) {
    const creation = {
        key: { id: messageId, remoteJid: JID },
        message: { pollCreationMessage: { name: 'Enquete', options: options.map((o) => ({ optionName: o })) } },
        pollUpdates: updates
    };
    sessions[sid].store.messages[JID] = [creation];
}

test('P3-3A poll vote: nativa agrega votos da mensagem em cache', async () => {
    const a = sha256Name('A');
    storePoll(NATIVE, 'poll1', ['A', 'B'], [
        { pollUpdateMessageKey: { id: 'u1', remoteJid: JID, participant: '5511911111111@s.whatsapp.net' }, vote: { selectedOptions: [a] } }
    ]);

    const r = await postJson(`/api/${NATIVE}/messages/poll-votes`, { number: '5511999999999', messageId: 'poll1' });
    assert.equal(r.status, 200);
    assert.equal(r.body.success, true);
    const aVotes = r.body.votes.find((v) => v.name === 'A');
    assert.ok(aVotes, 'opção A presente');
    assert.deepEqual(aVotes.voters, ['5511911111111@s.whatsapp.net']);
    assert.equal(sends(NATIVE).length, 0, 'consulta de votos não envia mensagem');
});

test('P3-3A poll vote: Evolution devolve { votes } e 404 quando ausente', async () => {
    const b = sha256Name('B');
    storePoll(EVO, 'poll2', ['A', 'B'], [
        { pollUpdateMessageKey: { id: 'u2', remoteJid: JID, participant: '5511922222222@s.whatsapp.net' }, vote: { selectedOptions: [b] } }
    ]);

    const r = await postJson(`/message/getPollVote/${EVO}`, { messageId: 'poll2' });
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.body.votes));
    assert.equal(r.body.votes.find((v) => v.name === 'B').voters[0], '5511922222222@s.whatsapp.net');

    const missing = await postJson(`/message/getPollVote/${EVO}`, { messageId: 'nao-existe' });
    assert.equal(missing.status, 404);
});

test('P3-3A: serviços compartilhados expõem editMessage/deleteMessageForEveryone/getPollVote', () => {
    const messaging = require('../src/services/messaging');
    assert.equal(typeof messaging.editMessage, 'function');
    assert.equal(typeof messaging.deleteMessageForEveryone, 'function');
    assert.equal(typeof messaging.getPollVote, 'function');
    assert.deepEqual(messaging.getPollVote(null, null), [], 'sem mensagem/agregador devolve []');
});

// ---------------------------------------------------------------------
// 5. Sticker e vídeo redondo (M-3 / P3-3B).
// ---------------------------------------------------------------------
test('P3-3B: service expõe sendSticker/sendPtv/readMediaSource', () => {
    const messaging = require('../src/services/messaging');
    assert.equal(typeof messaging.sendSticker, 'function');
    assert.equal(typeof messaging.sendPtv, 'function');
    assert.equal(typeof messaging.readMediaSource, 'function');
});

test('P3-3B sticker: nativa envia { sticker } e devolve { success, resolvedJid, result }', async () => {
    const media = Buffer.from('sticker-binary').toString('base64');
    const r = await postJson(`/api/${NATIVE}/messages/sticker`, { number: '5511999999999', media });
    assert.equal(r.status, 200);
    assert.equal(r.body.success, true);
    assert.equal(r.body.resolvedJid, JID);
    const sent = sends(NATIVE)[0];
    assert.equal(sent.jid, JID);
    assert.deepEqual(Object.keys(sent.payload), ['sticker']);
    assert.ok(Buffer.isBuffer(sent.payload.sticker));
    assert.equal(sent.payload.sticker.toString(), 'sticker-binary');
});

test('P3-3B ptv: nativa envia { video, ptv:true } e devolve { success, result }', async () => {
    const media = Buffer.from('video-binary').toString('base64');
    const r = await postJson(`/api/${NATIVE}/messages/ptv`, { number: '5511999999999', media });
    assert.equal(r.status, 200);
    assert.equal(r.body.success, true);
    const sent = sends(NATIVE)[0];
    assert.equal(sent.jid, JID);
    assert.equal(sent.payload.ptv, true);
    assert.ok(Buffer.isBuffer(sent.payload.video));
    assert.equal(sent.payload.video.toString(), 'video-binary');
});

test('P3-3B: Evolution sendSticker devolve resultado cru { sticker }', async () => {
    const sticker = Buffer.from('evo-sticker').toString('base64');
    const r = await postJson(`/message/sendSticker/${EVO}`, { number: '5511999999999', sticker });
    assert.equal(r.status, 200);
    assert.equal(r.body.success, undefined, 'Evolution NÃO embrulha em { success }');
    assert.ok(r.body.key?.id);
    const sent = sends(EVO)[0];
    assert.equal(sent.jid, JID);
    assert.deepEqual(Object.keys(sent.payload), ['sticker']);
    assert.equal(sent.payload.sticker.toString(), 'evo-sticker');
});

test('P3-3B: Evolution sendPtv aceita `video` e força ptv:true', async () => {
    const video = Buffer.from('evo-video').toString('base64');
    const r = await postJson(`/message/sendPtv/${EVO}`, { number: '5511999999999', video });
    assert.equal(r.status, 200);
    assert.ok(r.body.key?.id);
    const sent = sends(EVO)[0];
    assert.equal(sent.payload.ptv, true);
    assert.equal(sent.payload.video.toString(), 'evo-video');
});

test('P3-3B: mídia ausente retorna 400 nas duas camadas', async () => {
    const native = await postJson(`/api/${NATIVE}/messages/sticker`, { number: '5511999999999' });
    assert.equal(native.status, 400);
    const evo = await postJson(`/message/sendPtv/${EVO}`, { number: '5511999999999' });
    assert.equal(evo.status, 400);
});

test('P3-3B: URL bloqueada pelo anti-SSRF retorna 500 sem baixar destino interno', async () => {
    const r = await postJson(`/message/sendSticker/${EVO}`, { number: '5511999999999', sticker: 'http://127.0.0.1/secret' });
    assert.equal(r.status, 500);
    assert.equal(r.body.status, 'ERROR');
    assert.equal(sends(EVO).length, 0, 'nenhuma mensagem enviada quando SSRF é bloqueado');
});
