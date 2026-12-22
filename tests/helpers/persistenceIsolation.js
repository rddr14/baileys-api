'use strict';

/**
 * Isolamento de persistência para testes (helper interno, específico de teste).
 *
 * `src/whatsapp/persistence.js` resolve `WEBHOOKS_FILE`/`SESSION_SETTINGS_FILE`
 * uma única vez no load, a partir de `src/whatsapp/state.js`. Patchear apenas
 * `persistence.getWebhooks`/`getSessionSettings` NÃO isola as escritas
 * (`setWebhook`, `deleteWebhook`, `setSessionSetting`…), que continuam lendo e
 * gravando os JSONs REAIS. Em `node --test` vários arquivos rodam no MESMO
 * processo: quando dois arquivos patcham os getters em instantes diferentes,
 * um lê o estado do outro (falha intermitente, ex.: `security.p01` lendo o
 * `webhooks.json` de `security.p02`).
 *
 * Este helper redireciona TODAS as superfícies de persistência — inclui os
 * métodos de escrita e os paths em `state` — para arquivos temporários, de modo
 * que qualquer par de arquivos de teste fique isolado mesmo em paralelo.
 *
 * Uso: requerer logo no topo do arquivo de teste, antes de qualquer require de
 * `src/` que capture `persistence` (e antes dos requires de routers).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'baileys-persist-isolation-'));
const WEBHOOKS_FILE = path.join(TMP_DIR, 'webhooks.json');
const SETTINGS_FILE = path.join(TMP_DIR, 'session_settings.json');

if (!process.env.BAILEYS_DATA_DIR) {
    process.env.BAILEYS_DATA_DIR = TMP_DIR;
}

const state = require('../../src/whatsapp/state');
const persistence = require('../../src/whatsapp/persistence');

function readJson(file) {
    if (!fs.existsSync(file)) return {};
    try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
        return {};
    }
}

function writeJson(file, data) {
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
    return data;
}

function reset() {
    for (const file of [WEBHOOKS_FILE, SETTINGS_FILE]) {
        try { fs.rmSync(file, { force: true }); } catch (_) { /* ignora */ }
    }
}

function cleanup() {
    reset();
    try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) { /* ignora */ }
}

/** Aplica o redirect (idempotente; seguro chamar em `test.before`). */
function install() {
    state.WEBHOOKS_FILE = WEBHOOKS_FILE;
    state.SESSION_SETTINGS_FILE = SETTINGS_FILE;

    persistence.getWebhooks = () => readJson(WEBHOOKS_FILE);
    persistence.getSessionSettings = () => readJson(SETTINGS_FILE);
    persistence.saveWebhooks = (data) => writeJson(WEBHOOKS_FILE, data);
    persistence.setWebhook = (sessionId, url, secret, options = {}) => {
        const entry = secret
            ? { url, secret, signMode: options.signMode || 'simple', secretHeader: options.secretHeader }
            : url;
        writeJson(WEBHOOKS_FILE, { ...readJson(WEBHOOKS_FILE), [sessionId]: entry });
    };
    persistence.deleteWebhook = (sessionId) => {
        const next = { ...readJson(WEBHOOKS_FILE) };
        delete next[sessionId];
        writeJson(WEBHOOKS_FILE, next);
    };
}

install();

module.exports = {
    WEBHOOKS_FILE,
    SETTINGS_FILE,
    install,
    reset,
    cleanup
};
