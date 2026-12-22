'use strict';

/**
 * Testes unitários e de integração para botões interativos (WhatsApp Web + Mobile).
 *
 * Isolamento completo: `better-sqlite3` em memória antes de qualquer require de
 * `src/` e diretórios de estado/uploads em `os.tmpdir()`. Nenhum `.db`,
 * `webhooks.json`, `session_settings.json` ou arquivo de `uploads/` real é tocado.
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
process.env.UPLOADS_DIR = makeTmpDir('buttons-uploads-');

const state = require('../src/whatsapp/state');
const stateDir = makeTmpDir('buttons-state-');
state.BASE_DIR = stateDir;
state.WEBHOOKS_FILE = path.join(stateDir, 'webhooks.json');
state.SESSION_SETTINGS_FILE = path.join(stateDir, 'session_settings.json');

const express = require('express');
const routes = require('../src/routes');
const evolutionRoutes = require('../src/evolutionRoutes');
const {
    formatInteractiveButtons,
    buildInteractiveMessageContent,
    buildInteractiveAdditionalNodes,
    generateInteractiveMessage
} = require('../src/http/buttons');
const { markMessageDelivered } = require('../src/whatsapp/deliveryAck');
const { sessions } = state;

const NATIVE = 'btn_native';
const EVO = 'btn_evo';
const JID_1TO1 = '5511999999999@s.whatsapp.net';
const JID_GROUP = '120363000000000000@g.us';

function makeSock(log) {
    return {
        user: { id: '5511000000000:1@s.whatsapp.net' },
        onWhatsApp: async (n) => [{ exists: true, jid: `${n}@s.whatsapp.net` }],
        relayMessage: async (jid, message, options) => {
            log.push({ type: 'relayMessage', jid, message, options: options || {} });
            return options?.messageId || `relay-${log.length}`;
        },
        sendMessage: async (jid, payload, options) => {
            const id = `msg-${log.length + 1}`;
            log.push({ type: 'sendMessage', jid, payload, options: options || {} });
            return { key: { id, remoteJid: jid } };
        }
    };
}

function makeStore() {
    return { contacts: {}, chats: {}, messages: {}, labels: {}, labelAssocs: {} };
}

let server;
let baseUrl;

test.before(async () => {
    for (const key of Object.keys(sessions)) delete sessions[key];
    sessions[NATIVE] = { connectionStatus: 'connected', sock: makeSock([]), store: makeStore(), socketLog: [] };
    sessions[EVO] = { connectionStatus: 'connected', sock: makeSock([]), store: makeStore(), socketLog: [] };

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

function relays(sid) {
    return sessions[sid].socketLog.filter((e) => e.type === 'relayMessage');
}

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
// 2. Testes unitários de src/http/buttons.js
// ---------------------------------------------------------------------
test('buildInteractiveMessageContent: sem viewOnceMessage e com interactiveMessage + messageContextInfo na raiz', () => {
    const formattedButtons = formatInteractiveButtons([
        { type: 'quick_reply', text: 'Sim ✅', id: 'btn_sim' },
        { type: 'quick_reply', text: 'Não ❌', id: 'btn_nao' },
        { type: 'copy', text: 'Copiar Pix', code: '000201PIX' },
        { type: 'url', text: 'Abrir Site', url: 'https://example.com' },
        { type: 'call', text: 'Ligar', phone: '5511999999999' }
    ]);

    const content = buildInteractiveMessageContent({
        title: 'Confirmação',
        body: 'Deseja continuar?',
        footer: 'Atendimento',
        formattedButtons
    });

    assert.equal('viewOnceMessage' in content, false, 'não deve encapsular em viewOnceMessage');
    assert.deepEqual(content.messageContextInfo, {
        deviceListMetadata: {},
        deviceListMetadataVersion: 2
    });
    assert.ok(content.interactiveMessage);
    assert.deepEqual(content.interactiveMessage.header, {
        title: 'Confirmação',
        hasMediaAttachment: false
    });
    assert.deepEqual(content.interactiveMessage.body, { text: 'Deseja continuar?' });
    assert.deepEqual(content.interactiveMessage.footer, { text: 'Atendimento' });
    assert.equal(content.interactiveMessage.nativeFlowMessage.buttons.length, 5);
    assert.equal(content.interactiveMessage.nativeFlowMessage.messageParamsJson, '');
    assert.equal(content.interactiveMessage.nativeFlowMessage.messageVersion, 1);

    const waMsg = generateInteractiveMessage(JID_1TO1, content, '5511000000000:1@s.whatsapp.net');
    assert.equal(waMsg.message.viewOnceMessage, null);
    assert.ok(waMsg.message.interactiveMessage);
    assert.ok(waMsg.message.messageContextInfo);
    assert.equal(waMsg.message.interactiveMessage.nativeFlowMessage.buttons.length, 5);
});

test('formatInteractiveButtons: formata quick_reply, cta_copy, cta_url e cta_call em ambas as camadas', () => {
    const formatted = formatInteractiveButtons([
        { type: 'quick_reply', text: 'Sim ✅', id: 'btn_sim' },
        { type: 'copy', displayText: 'Copiar Código', copyCode: 'ABC123' },
        { type: 'url', displayText: 'Ver Fatura', url: 'https://financeiro.example.com/1' },
        { type: 'call', displayText: 'Falar Agora', phoneNumber: '+5511988887777' }
    ]);

    assert.equal(formatted[0].name, 'quick_reply');
    assert.deepEqual(JSON.parse(formatted[0].buttonParamsJson), {
        display_text: 'Sim ✅',
        id: 'btn_sim'
    });

    assert.equal(formatted[1].name, 'cta_copy');
    assert.deepEqual(JSON.parse(formatted[1].buttonParamsJson), {
        display_text: 'Copiar Código',
        id: 'copy_2',
        copy_code: 'ABC123'
    });

    assert.equal(formatted[2].name, 'cta_url');
    assert.deepEqual(JSON.parse(formatted[2].buttonParamsJson), {
        display_text: 'Ver Fatura',
        url: 'https://financeiro.example.com/1',
        merchant_url: 'https://financeiro.example.com/1'
    });

    assert.equal(formatted[3].name, 'cta_call');
    assert.deepEqual(JSON.parse(formatted[3].buttonParamsJson), {
        display_text: 'Falar Agora',
        phone_number: '+5511988887777'
    });
});

test('buildInteractiveAdditionalNodes: inclui nó biz (interactive -> native_flow) sem nó bot', () => {
    const expectedBiz = {
        tag: 'biz',
        attrs: {},
        content: [
            {
                tag: 'interactive',
                attrs: { type: 'native_flow', v: '1' },
                content: [
                    {
                        tag: 'native_flow',
                        attrs: { v: '9', name: 'mixed' }
                    }
                ]
            }
        ]
    };

    assert.deepEqual(buildInteractiveAdditionalNodes(JID_1TO1), [expectedBiz]);
    assert.deepEqual(buildInteractiveAdditionalNodes('987654321@lid'), [expectedBiz]);
    assert.deepEqual(buildInteractiveAdditionalNodes(JID_GROUP), [expectedBiz]);
});

// ---------------------------------------------------------------------
// 3. Testes de integração das rotas nativas e Evolution
// ---------------------------------------------------------------------
test('POST /api/:sessionId/messages/buttons: envia via relayMessage sem viewOnceMessage e com additionalNodes (1:1)', async () => {
    const res = await postJson(`/api/${NATIVE}/messages/buttons`, {
        number: '5511999999999',
        title: 'Confirmação',
        body: 'Escolha uma opção:',
        footer: 'Sistema',
        protectionMode: 'button_only'
    });

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.modeUsed, 'button_only');
    assert.equal(res.body.fallbackTimeoutMs, null);
    assert.equal(res.body.resolvedJid, JID_1TO1);
    assert.equal(res.body.buttonsCount, 2);
    assert.ok(res.body.messageId);

    const calls = relays(NATIVE);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].jid, JID_1TO1);
    assert.equal(calls[0].message.viewOnceMessage, null);
    assert.ok(calls[0].message.interactiveMessage);
    assert.ok(calls[0].message.messageContextInfo);
    assert.deepEqual(calls[0].options.additionalNodes, buildInteractiveAdditionalNodes(JID_1TO1));
});

test('POST /api/:sessionId/messages/buttons: omite nó bot em grupo @g.us', async () => {
    const res = await postJson(`/api/${NATIVE}/messages/buttons`, {
        number: JID_GROUP,
        body: 'Enquete rápida',
        protectionMode: 'button_only',
        buttons: [
            { type: 'quick_reply', text: 'Sim', id: 'sim' },
            { type: 'quick_reply', text: 'Não', id: 'nao' }
        ]
    });

    assert.equal(res.status, 200);
    assert.equal(res.body.resolvedJid, JID_GROUP);

    const calls = relays(NATIVE);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].options.additionalNodes, buildInteractiveAdditionalNodes(JID_GROUP));
    assert.equal(calls[0].options.additionalNodes.some((n) => n.tag === 'bot'), false);
});

test('POST /api/:sessionId/messages/copy: chama relayMessage com cta_copy e additionalNodes e preserva smart_fallback', async () => {
    const res = await postJson(`/api/${NATIVE}/messages/copy`, {
        number: '5511999999999',
        title: 'Pix',
        body: 'Copie o código abaixo:',
        buttonText: 'Copiar Pix',
        code: '00020126580014br.gov.bcb.pix',
        protectionMode: 'smart_fallback',
        fallbackTimeoutMs: 5000
    });

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.modeUsed, 'smart_fallback');
    assert.equal(res.body.fallbackTimeoutMs, 5000);
    assert.equal(res.body.buttonsCount, 1);

    // Confirma ACK imediatamente para não disparar fallback pendente após o fim do teste
    markMessageDelivered(NATIVE, res.body.messageId);

    const calls = relays(NATIVE);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].message.viewOnceMessage, null);
    const btn = calls[0].message.interactiveMessage.nativeFlowMessage.buttons[0];
    assert.equal(btn.name, 'cta_copy');
    assert.equal(JSON.parse(btn.buttonParamsJson).copy_code, '00020126580014br.gov.bcb.pix');
    assert.deepEqual(calls[0].options.additionalNodes, buildInteractiveAdditionalNodes(JID_1TO1));
});

test('POST /api/:sessionId/messages/buttons: modo text_only envia texto via sendMessage sem chamar relayMessage', async () => {
    const res = await postJson(`/api/${NATIVE}/messages/buttons`, {
        number: '5511999999999',
        body: 'Código de verificação',
        protectionMode: 'text_only',
        buttons: [{ type: 'copy', text: 'Copiar', code: '998877' }]
    });

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.modeUsed, 'text_only');
    assert.equal(relays(NATIVE).length, 0);
    assert.equal(sends(NATIVE).length, 2);
});

test('POST /message/sendButtons/:instance (Evolution): chama relayMessage sem viewOnceMessage e com additionalNodes', async () => {
    const res = await postJson(`/message/sendButtons/${EVO}`, {
        number: '5511999999999',
        title: 'Fatura',
        description: 'Pague sua fatura',
        footer: 'MinhaEmpresa',
        protectionMode: 'button_only',
        buttons: [
            { type: 'copy', displayText: 'Copiar Pix', copyCode: 'PIX-123' },
            { type: 'url', displayText: 'Ver Online', url: 'https://example.com/fatura' },
            { type: 'call', displayText: 'Suporte', phoneNumber: '5511988887777' },
            { type: 'quick_reply', displayText: 'Confirmar', id: 'ok' }
        ]
    });

    assert.equal(res.status, 200);
    assert.ok(res.body?.key?.id);
    assert.equal(res.body?.key?.remoteJid, JID_1TO1);

    const calls = relays(EVO);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].jid, JID_1TO1);
    assert.equal(calls[0].message.viewOnceMessage, null);
    assert.ok(calls[0].message.interactiveMessage);
    assert.ok(calls[0].message.messageContextInfo);
    assert.equal(calls[0].message.interactiveMessage.nativeFlowMessage.buttons.length, 4);
    assert.deepEqual(calls[0].options.additionalNodes, buildInteractiveAdditionalNodes(JID_1TO1));
});

test('POST /message/sendButtons/:instance (Evolution): valida P2-1 e preserva text_only', async () => {
    const invalidRes = await postJson(`/message/sendButtons/${EVO}`, {
        number: null,
        description: 'Sem número'
    });
    assert.equal(invalidRes.status, 400);
    assert.equal(relays(EVO).length, 0);

    const textOnlyRes = await postJson(`/message/sendButtons/${EVO}`, {
        number: '5511999999999',
        description: 'Somente texto',
        protectionMode: 'text_only',
        buttons: []
    });
    assert.equal(textOnlyRes.status, 200);
    assert.ok(textOnlyRes.body?.key?.id);
    assert.equal(relays(EVO).length, 0);
    assert.equal(sends(EVO).length, 1);

    const groupRes = await postJson(`/message/sendButtons/${EVO}`, {
        number: JID_GROUP,
        description: 'Mensagem no grupo',
        protectionMode: 'button_only',
        buttons: [{ type: 'quick_reply', displayText: 'Sim', id: 'sim' }]
    });
    assert.equal(groupRes.status, 200);
    assert.equal(groupRes.body?.key?.remoteJid, JID_GROUP);
    const evoRelays = relays(EVO);
    assert.equal(evoRelays.length, 1);
    assert.deepEqual(evoRelays[0].options.additionalNodes, buildInteractiveAdditionalNodes(JID_GROUP));
    assert.equal(evoRelays[0].options.additionalNodes.some((n) => n.tag === 'bot'), false);
});
