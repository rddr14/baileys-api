'use strict';

/**
 * P3-3C: API key opcional por sessão, persistida em `session_settings.json`.
 *
 * A chave admin global (`API_KEYS`/`API_KEY`) continua valendo para TODAS as
 * rotas. A `apiKey` de uma sessão vale ESTRITAMENTE para as rotas da própria
 * `:sessionId`/`:instance` (a checagem/escopo fica em `src/apiKeyAuth.js`).
 *
 * Este módulo é puro sobre dependências injetadas (`getSessionSettings` e a
 * mutação serializada), evitando duplicar a lógica de escrita atômica do
 * `whatsapp/persistence`. Assim `persistence` apenas reexporta estes helpers.
 */

/**
 * @param {() => Record<string, any>} getSessionSettings
 * @param {(file: string, mutator: (current: any) => any) => any} mutateJson
 * @param {string} settingsFile
 */
function createSessionApiKeyStore({ getSessionSettings, mutateJson, settingsFile }) {
    function getSessionApiKey(sessionId) {
        const value = getSessionSettings()[sessionId]?.apiKey;
        if (typeof value !== 'string') return null;
        const trimmed = value.trim();
        return trimmed ? trimmed : null;
    }

    // Define/remove a apiKey de uma sessão. `null`/vazio remove o campo mantendo
    // os demais settings intactos. Grava via mutação serializada (Promise).
    function setSessionApiKey(sessionId, apiKey) {
        const value = typeof apiKey === 'string' ? apiKey.trim() : '';
        return mutateJson(settingsFile, (current) => {
            const settings = current && !Array.isArray(current) ? current : {};
            const existing = settings[sessionId];
            const nextSession = { ...(existing && typeof existing === 'object' ? existing : {}) };
            if (value) nextSession.apiKey = value;
            else delete nextSession.apiKey;
            return { ...settings, [sessionId]: nextSession };
        });
    }

    return { getSessionApiKey, setSessionApiKey };
}

module.exports = { createSessionApiKeyStore };
