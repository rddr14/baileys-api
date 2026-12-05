'use strict';

/**
 * Testes da fase P2-1 (validação de entrada e proteção de borda).
 *
 * Isolamento:
 * - `better-sqlite3` é interceptado para um banco em memória ANTES de qualquer
 *   require de `src/` (nunca toca em `global_directory.db`).
 * - `UPLOADS_DIR` é redirecionado para um diretório temporário (`os.tmpdir()`),
 *   removido no `after`.
 * - Sessões são mocks em memória; nenhuma conexão real é feita.
 * - Ambiente limpo por teste (limites lidos do env a cada requisição).
 *
 * Cobre: 400 em entradas inválidas, `number`/`remoteJid`/`phone`/`participants`
 * atípicos (null/undefined/objeto/array misto/número), clamping/rejeição de
 * `typingDelay`/`delay`/`duration` e limite de lote de `/directory/sync-crm`.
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
const UPLOADS_DIR = makeTmpDir('baileys-p21-uploads-');
process.env.UPLOADS_DIR = UPLOADS_DIR;
process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'silent';

const express = require('express');
const routes = require('../src/routes');
const evolutionRoutes = require('../src/evolutionRoutes');
const whatsapp = require('../src/whatsapp');
const { sessions } = require('../src/whatsapp/state');
const validation = require('../src/http/validation');
const validationLimits = require('../src/http/validationLimits');
const jidHelpers = require('../src/http/jid');

// ---------------------------------------------------------------------
// 2. Helpers de ambiente / HTTP / sonda do socket.
// ---------------------------------------------------------------------
const ENV_KEYS = [
    'TYPING_DELAY_MIN_MS',
    'TYPING_DELAY_MAX_MS',
    'PRESENCE_DURATION_MIN_MS',
    'PRESENCE_DURATION_MAX_MS',
    'DIRECTORY_SYNC_MAX_ITEMS',
    'GROUP_PARTICIPANTS_MAX_ITEMS'
];
const originalEnv = {};
for (const key of ENV_KEYS) originalEnv[key] = process.env[key];

function resetEnv() {
    for (const key of ENV_KEYS) {
        if (originalEnv[key] === undefined) delete process.env[key];
        else process.env[key] = originalEnv[key];
    }
}

// Registra as chamadas de envio para inspecionar o que de fato foi enfileirado.
const sendLog = [];

function makeSock() {
    return {
        user: { id: '5511000000000:1@s.whatsapp.net' },
        onWhatsApp: async (n) => [{ exists: true, jid: `${n}@s.whatsapp.net` }],
        sendMessage: async (jid, payload) => {
            sendLog.push({ type: 'sendMessage', jid, payload });
            return { key: { id: `msg-${sendLog.length}` } };
        },
        sendPresenceUpdate: async (state, jid) => {
            sendLog.push({ type: 'presence', state, jid });
        },
        readMessages: async (keys) => { sendLog.push({ type: 'readMessages', keys }); },
        groupParticipantsUpdate: async (jid, participants, action) => {
            sendLog.push({ type: 'groupParticipantsUpdate', jid, participants, action });
            return [{ status: '200' }];
        },
        groupCreate: async (subject, participants) => {
            sendLog.push({ type: 'groupCreate', subject, participants });
            return { id: '123@g.us' };
        },
        addChatLabel: async (jid, labelId) => { sendLog.push({ type: 'addChatLabel', jid, labelId }); },
        removeChatLabel: async (jid, labelId) => { sendLog.push({ type: 'removeChatLabel', jid, labelId }); },
        addMessageLabel: async (jid, id, labelId) => { sendLog.push({ type: 'addMessageLabel', jid, id, labelId }); },
        removeMessageLabel: async (jid, id, labelId) => { sendLog.push({ type: 'removeMessageLabel', jid, id, labelId }); }
    };
}

let server;
let baseUrl;
let mockStore;

test.before(async () => {
    for (const key of Object.keys(sessions)) delete sessions[key];
    sessions['p21'] = { connectionStatus: 'connected', sock: makeSock(), store: {} };
    sessions['p21evo'] = { connectionStatus: 'connected', sock: makeSock(), store: {} };
    mockStore = { contacts: {}, chats: {}, messages: {}, labels: {} };

    const app = express();
    app.use(express.json());
    app.use('/api', routes);
    app.use(evolutionRoutes);
    app.use('/api', evolutionRoutes);
    // Fiação mínima dos mocks para rotas que dependem do store.
    whatsapp.getStore = () => mockStore;

    await new Promise((resolve) => {
        server = app.listen(0, '127.0.0.1', resolve);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
    if (server) await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    for (const key of Object.keys(sessions)) delete sessions[key];
    resetEnv();
    for (const dir of tmpDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    }
});

test.beforeEach(() => {
    resetEnv();
    sendLog.length = 0;
});

async function postJson(pathname, body) {
    const res = await fetch(`${baseUrl}${pathname}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
    });
    let json = null;
    try { json = await res.json(); } catch (_) {}
    return { res, json };
}

function assertValidationError(res, json, { code } = {}) {
    assert.equal(res.status, 400, 'esperava HTTP 400');
    assert.ok(json && typeof json === 'object', 'payload deve ser JSON');
    assert.equal(json.status, 'ERROR');
    assert.equal(typeof json.error, 'string');
    assert.equal(typeof json.code, 'string');
    assert.ok(Array.isArray(json.details));
    if (code) assert.equal(json.code, code);
}

// ---------------------------------------------------------------------
// 3. Validadores puros (validation.js / validationLimits.js).
// ---------------------------------------------------------------------
test('validationValues: normalização defensiva de destino/JID/limites', () => {
    assert.equal(validation.normalizeTarget(null), null);
    assert.equal(validation.normalizeTarget(undefined), null);
    assert.equal(validation.normalizeTarget({ a: 1 }), null);
    assert.equal(validation.normalizeTarget('   '), null);
    assert.equal(validation.normalizeTarget('null'), null);
    assert.equal(validation.normalizeTarget(5511999999999), '5511999999999');
    assert.equal(validation.normalizeTarget('+55 (11) 99999-9999'), '5511999999999');
    assert.equal(validation.normalizeTarget('123456789012345@g.us'), '123456789012345@g.us');

    assert.equal(validation.toPhoneJid({}), null);
    assert.equal(validation.toPhoneJid('5511'), '5511@s.whatsapp.net');
    assert.equal(validation.toPhoneJid('123@g.us'), '123@g.us');

    assert.deepEqual(
        validation.normalizeTargetList([null, '5511999999999', { x: 1 }, 5511888888888, 'abc']),
        ['5511999999999', '5511888888888']
    );
    assert.equal(validation.normalizeTargetList(undefined), null);
    assert.deepEqual(validation.normalizeTargetList('5511999999999'), ['5511999999999']);

    assert.equal(validation.toInteger('12000'), 12000);
    assert.equal(validation.toInteger(' 12 '), 12);
    assert.equal(validation.toInteger({}), null);
    assert.equal(validation.toInteger('12.5'), null);
    assert.equal(validation.toInteger(true), null);
});

test('validationErrorPayload: detalhes são estruturados e não ecoam valores', () => {
    const payload = validation.validationErrorPayload('Entrada inválida.', [
        { field: 'number', message: 'número inválido' },
        { field: 'text', message: 'deve ser texto' },
        { field: 'message', message: 'obrigatório' }
    ]);
    assert.equal(payload.status, 'ERROR');
    assert.equal(payload.code, 'VALIDATION_ERROR');
    assert.equal(payload.error, 'Entrada inválida.');
    assert.deepEqual(payload.details, [
        { field: 'number', message: 'número inválido' },
        { field: 'input', message: 'deve ser texto' },
        { field: 'input', message: 'obrigatório' }
    ]);
});

test('validationLimits: lê env com defaults e tolera valores incoerentes', () => {
    delete process.env.TYPING_DELAY_MAX_MS;
    delete process.env.TYPING_DELAY_MIN_MS;
    assert.deepEqual(validationLimits.delayLimits('typing'), { min: 0, max: 15000 });
    assert.deepEqual(validationLimits.delayLimits('presence'), { min: 0, max: 15000 });

    process.env.TYPING_DELAY_MAX_MS = '500';
    process.env.TYPING_DELAY_MIN_MS = '900';
    assert.deepEqual(validationLimits.delayLimits('typing'), { min: 900, max: 900 }, 'min nunca excede max');

    process.env.TYPING_DELAY_MAX_MS = 'abc';
    assert.equal(validationLimits.delayLimits('typing').max, 15000, 'env inválido volta ao default');

    delete process.env.DIRECTORY_SYNC_MAX_ITEMS;
    assert.equal(validationLimits.directorySyncMaxItems(), 5000);
    process.env.DIRECTORY_SYNC_MAX_ITEMS = '10';
    assert.equal(validationLimits.directorySyncMaxItems(), 10);
    process.env.DIRECTORY_SYNC_MAX_ITEMS = '0';
    assert.equal(validationLimits.directorySyncMaxItems(), 5000, 'valor < 1 volta ao default');
});

test('jid helpers: formatJid/matchPhone não quebram com tipos atípicos', () => {
    assert.equal(jidHelpers.formatJid(null), null);
    assert.equal(jidHelpers.formatJid(undefined), null);
    assert.equal(jidHelpers.formatJid({}), null);
    assert.equal(jidHelpers.formatJid('123456789@g.us'), '123456789@g.us');
    assert.equal(jidHelpers.formatJid(5511999999999), '5511999999999@s.whatsapp.net');
    assert.equal(jidHelpers.matchPhone(null, '5511'), false);
    assert.equal(jidHelpers.matchPhone({}, []), false);
    assert.equal(jidHelpers.matchPhone('5511999999999', 99999999), true);
});

// ---------------------------------------------------------------------
// 4. Rotas nativas: 400 em entradas inválidas (number atípico).
// ---------------------------------------------------------------------
test('messages/text: number null/objeto/array e message ausente → 400', async () => {
    const cases = [
        { message: 'oi' },
        { number: null, message: 'oi' },
        { number: { foo: 'bar' }, message: 'oi' },
        { number: [], message: 'oi' },
        { number: '   ', message: 'oi' },
        { number: '5511999999999' },
        { number: '5511999999999', message: { text: 'objeto' } }
    ];
    for (const body of cases) {
        const { res, json } = await postJson('/api/p21/messages/text', body);
        assertValidationError(res, json);
    }
    assert.equal(sendLog.filter((s) => s.type === 'sendMessage').length, 0, 'nada deve ser enviado');
});

test('messages/text: number numérico/enviável continua funcionando', async () => {
    const { res, json } = await postJson('/api/p21/messages/text', { number: 5511999999999, message: 'ok' });
    assert.equal(res.status, 200);
    assert.equal(json.success, true);
    assert.equal(json.resolvedJid, '5511999999999@s.whatsapp.net');
    assert.equal(json.result.key.id, 'msg-1');
});

test('messages/text: typingDelay acima do teto é rejeitado e válido é clampado', async () => {
    const over = await postJson('/api/p21/messages/text', { number: '5511999999999', message: 'x', typingDelay: 999999 });
    assertValidationError(over.res, over.json);

    const negative = await postJson('/api/p21/messages/text', { number: '5511999999999', message: 'x', typingDelay: -5 });
    assertValidationError(negative.res, negative.json);

    const notNumeric = await postJson('/api/p21/messages/text', { number: '5511999999999', message: 'x', typingDelay: 'abc' });
    assertValidationError(notNumeric.res, notNumeric.json);

    process.env.TYPING_DELAY_MAX_MS = '10';
    const ok = await postJson('/api/p21/messages/text', { number: '5511999999999', message: 'x', typingDelay: 5 });
    assert.equal(ok.res.status, 200);
    const typingEvents = sendLog.filter((s) => s.type === 'presence' && s.state === 'composing');
    assert.equal(typingEvents.length, 1, 'presença de digitação deve ser enviada dentro do teto');
});

test('presence: number/duration atípicos e acima do teto → 400', async () => {
    const cases = [
        {},
        { number: null },
        { number: { id: 1 } },
        { number: '5511999999999', duration: 'x' },
        { number: '5511999999999', duration: 999999 }
    ];
    for (const body of cases) {
        const { res, json } = await postJson('/api/p21/presence', body);
        assertValidationError(res, json);
    }
    const ok = await postJson('/api/p21/presence', { number: '5511999999999', duration: 0 });
    assert.equal(ok.res.status, 200);
    assert.equal(ok.json.success, true);
});

test('messages/location, poll, contact, react, read: entradas inválidas → 400', async () => {
    const cases = [
        ['/api/p21/messages/location', {}],
        ['/api/p21/messages/location', { number: null, lat: 1, lng: 2 }],
        ['/api/p21/messages/location', { number: '5511999999999', lat: null, lng: 2 }],
        ['/api/p21/messages/poll', { number: '5511999999999', name: 'p', values: 'nao-array' }],
        ['/api/p21/messages/poll', { number: '5511999999999', name: 'p', values: [null, {}, []] }],
        ['/api/p21/messages/contact', { number: '5511999999999', contactName: 'A' }],
        ['/api/p21/messages/contact', { number: '5511999999999', contactName: 'A', contactPhone: {} }],
        ['/api/p21/messages/react', { number: null, messageId: 'm', emoji: 'x' }],
        ['/api/p21/messages/read', { number: {}, messageId: 'm' }]
    ];
    for (const [url, body] of cases) {
        const { res, json } = await postJson(url, body);
        assertValidationError(res, json);
    }
});

test('labels/chat|message: number/labelId atípicos → 400', async () => {
    const cases = [
        ['/api/p21/labels/chat/add', { number: null, labelId: '1' }],
        ['/api/p21/labels/chat/remove', { number: '5511999999999' }],
        ['/api/p21/labels/message/add', { number: '5511999999999', labelId: '1' }],
        ['/api/p21/labels/message/remove', { number: {}, messageId: 'm', labelId: '1' }]
    ];
    for (const [url, body] of cases) {
        const { res, json } = await postJson(url, body);
        assertValidationError(res, json);
    }
});

test('groups/:participants: participantes atípicos → 400; misto válido é normalizado', async () => {
    const create = await postJson('/api/p21/groups/create', { subject: 'G', participants: [null, {}, 'abc'] });
    assertValidationError(create.res, create.json);

    const update = await postJson('/api/p21/groups/123@g.us/participants', { participants: [] });
    assertValidationError(update.res, update.json);

    const ok = await postJson('/api/p21/groups/123@g.us/participants', {
        participants: ['5511999999999', 5511888888888, null, 'abc']
    });
    assert.equal(ok.res.status, 200);
    const call = sendLog.find((s) => s.type === 'groupParticipantsUpdate');
    assert.deepEqual(call.participants, ['5511999999999@s.whatsapp.net', '5511888888888@s.whatsapp.net']);
});

test('chats/mark-unread e contacts/update: destinos atípicos → 400', async () => {
    const mark = await postJson('/api/p21/chats/mark-unread', { chat: { a: 1 }, number: [] });
    assert.equal(mark.res.status, 400);
    assert.equal(typeof mark.json.error, 'string');

    const update = await postJson('/api/p21/contacts/update', { number: null, name: 'A' });
    assertValidationError(update.res, update.json);

    const updateBad = await postJson('/api/p21/contacts/update', { number: 'abc', name: 'A' });
    assert.equal(updateBad.res.status, 400);
});

// ---------------------------------------------------------------------
// 5. Rotas Evolution: 400 em entradas inválidas.
// ---------------------------------------------------------------------
test('evolution sendText: number/text inválidos → 400; delay acima do teto → 400', async () => {
    const cases = [
        { text: 'oi' },
        { number: null, text: 'oi' },
        { number: { x: 1 }, text: 'oi' },
        { number: '5511999999999' },
        { number: '5511999999999', text: 'oi', delay: 999999 }
    ];
    for (const body of cases) {
        const { res, json } = await postJson('/message/sendText/p21evo', body);
        assert.equal(res.status, 400, `esperava 400 para ${JSON.stringify(body)}`);
        assert.equal(json.status, 'ERROR');
        assert.equal(typeof (json.error || json.message), 'string');
    }
    assert.equal(sendLog.filter((s) => s.type === 'sendMessage').length, 0);

    const ok = await postJson('/message/sendText/p21evo', { number: '5511999999999', text: 'oi', delay: 0 });
    assert.equal(ok.res.status, 200);
});

test('evolution sendMedia/sendWhatsAppAudio: media/audio ausentes ou objetos → 400', async () => {
    for (const [url, body] of [
        ['/message/sendMedia/p21evo', { number: '5511999999999' }],
        ['/message/sendMedia/p21evo', { number: '5511999999999', media: { url: 'x' } }],
        ['/message/sendWhatsAppAudio/p21evo', { number: '5511999999999', audio: null }]
    ]) {
        const { res, json } = await postJson(url, body);
        assert.equal(res.status, 400);
        assert.equal(json.status, 'ERROR');
    }
});

test('evolution whatsappNumbers: numbers atípicos → 400; array misto filtra inválidos', async () => {
    const empty = await postJson('/chat/whatsappNumbers/p21evo', { numbers: [null, {}, 'abc'] });
    assert.equal(empty.res.status, 400);

    const ok = await postJson('/chat/whatsappNumbers/p21evo', { numbers: ['5511999999999', null, 5511888888888] });
    assert.equal(ok.res.status, 200);
    const list = Array.isArray(ok.json) ? ok.json : (await ok.res.json().catch(() => ok.json));
    assert.equal(list.length, 2);
    assert.deepEqual(list.map((r) => r.number), ['5511999999999', '5511888888888']);
});

test('evolution sendPresence/updateContact/saveContact/fetchHistory: entradas inválidas → 400', async () => {
    const cases = [
        ['/chat/sendPresence/p21evo', {}],
        ['/chat/sendPresence/p21evo', { number: '5511999999999', delay: 999999 }],
        ['/chat/updateContact/p21evo', { number: null, name: 'X' }],
        ['/chat/saveContactOnDevice/p21evo', { phone: {}, name: 'X' }],
        ['/chat/fetchHistoryOnDemand/p21evo', { jid: { a: 1 } }]
    ];
    for (const [url, body] of cases) {
        const { res, json } = await postJson(url, body);
        assert.equal(res.status, 400, `${url} deveria retornar 400`);
        assert.ok(['ERROR', 'error', 'SUCCESS'].includes(json.status) || json.error || json.message, `${url} sem envelope reconhecível`);
    }
});

test('evolution updateParticipant/sendContact/sendPoll: participantes/contato inválidos → 400', async () => {
    const cases = [
        ['/group/updateParticipant/p21evo', { groupJid: '123@g.us', participants: [null, {}] }],
        ['/message/sendContact/p21evo', { number: '5511999999999', contact: [null] }],
        ['/message/sendPoll/p21evo', {}],
        ['/message/reaction/p21evo', { reaction: 'x' }]
    ];
    for (const [url, body] of cases) {
        const { res, json } = await postJson(url, body);
        assert.equal(res.status, 400, `${url} deveria retornar 400`);
        assert.ok(json.status === 'ERROR' || json.error, `${url} sem envelope de erro`);
    }
});

test('evolution updateParticipant: array misto é normalizado antes do envio', async () => {
    const { res } = await postJson('/group/updateParticipant/p21evo', {
        groupJid: '123',
        participants: ['5511999999999', null, {}, 5511888888888]
    });
    assert.equal(res.status, 200);
    const call = sendLog.find((s) => s.type === 'groupParticipantsUpdate');
    assert.equal(call.jid, '123@g.us');
    assert.deepEqual(call.participants, ['5511999999999@s.whatsapp.net', '5511888888888@s.whatsapp.net']);
});

// ---------------------------------------------------------------------
// 6. Limite de lote em /directory/sync-crm.
// ---------------------------------------------------------------------
test('directory/sync-crm: lote acima de DIRECTORY_SYNC_MAX_ITEMS → 400 (BATCH_TOO_LARGE)', async () => {
    process.env.DIRECTORY_SYNC_MAX_ITEMS = '3';
    const records = Array.from({ length: 4 }, () => ({ phone: '5511999999999', crmName: 'Cliente' }));
    const { res, json } = await postJson('/api/directory/sync-crm', { records });
    assertValidationError(res, json, { code: 'BATCH_TOO_LARGE' });
    assert.equal(json.details[0].field, 'records');
});

test('directory/sync-crm: default de 5000 itens e lote dentro do limite é aceito', async () => {
    delete process.env.DIRECTORY_SYNC_MAX_ITEMS;
    const ok = await postJson('/api/directory/sync-crm', { records: [{ phone: '5511999999999', crmName: 'Cliente' }] });
    assert.equal(ok.res.status, 200);
    assert.equal(ok.json.success, true);
    assert.equal(typeof ok.json.synced, 'number');

    // Contrato preservado para corpo sem `records` (array vazio → 0 sincronizados).
    const empty = await postJson('/api/directory/sync-crm', {});
    assert.equal(empty.res.status, 200);
    assert.equal(empty.json.synced, 0);
});
