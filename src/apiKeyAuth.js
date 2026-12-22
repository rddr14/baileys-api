const crypto = require('crypto');

// Autenticação por API Key opcional em desenvolvimento/teste.
// - Em NODE_ENV=production a ausência de chave é fail-closed: HTTP 503.
// - Fora de produção, sem chave a API roda aberta (comportamento histórico).
// - Com chave(s) cadastrada(s), todas as rotas protegidas passam a exigi-la.
// A chave é aceita em: header 'x-api-key', 'apikey' ou 'Authorization: Bearer <key>'.
// Variáveis de ambiente: API_KEYS e API_KEY (ambas CSV).

function getApiKeys(env = process.env) {
    const raw = [env.API_KEYS, env.API_KEY]
        .filter(Boolean)
        .join(',');
    return raw
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean);
}

function extractKey(req) {
    const headerKey = req.headers['x-api-key'] || req.headers['apikey'];
    if (headerKey) return String(headerKey).trim();

    const auth = req.headers['authorization'];
    if (auth && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();

    return null;
}

function safeEqual(a, b) {
    const bufA = Buffer.from(String(a));
    const bufB = Buffer.from(String(b));
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

function isProduction(env = process.env) {
    return env.NODE_ENV === 'production';
}

function isValidApiKey(provided, env = process.env) {
    if (!provided) return false;
    const keys = getApiKeys(env);
    return keys.some((k) => safeEqual(k, provided));
}

// P3-3C: raízes estáticas das rotas Evolution (identifier no ÚLTIMO segmento,
// ex.: `/message/sendText/:instance`). As rotas nativas usam `:sessionId` no
// PRIMEIRO segmento e NÃO começam com estas raízes.
const EVOLUTION_ROOTS = new Set(['instance', 'webhook', 'chat', 'message', 'group', 'label']);
// Segmentos estáticos de rotas nativas administrativas (sem `:sessionId`).
const NATIVE_ADMIN_ROOTS = new Set(['sessions', 'metrics', 'directory', 'sse-token', 'atendimento-events']);
// Ações Evolution sob `/instance/...` que carregam `:instance` no 3º segmento.
const INSTANCE_SCOPED_ACTIONS = new Set(['connect', 'connectionState', 'logout', 'delete', 'update']);

/**
 * Extrai o `:sessionId`/`:instance` de uma requisição a partir do caminho.
 * Retorna `null` para rotas sem identificador de sessão (ex.: `/api/sessions`,
 * `/instance/create`, `/api/metrics`). O gate é montado em `app` (antes do
 * roteamento), por isso `req.params` ainda não está preenchido: derivamos do
 * path. Um prefixo opcional `/api` é removido antes da classificação.
 * @param {{ path?: string, originalUrl?: string, url?: string }} req
 * @returns {string|null}
 */
function extractIdentifier(req) {
    const raw = String(req?.path || req?.originalUrl || req?.url || '').split('?')[0];
    const segments = raw.split('/').filter(Boolean);
    if (segments.length === 0) return null;
    if (segments[0] === 'api') segments.shift();
    if (segments.length === 0) return null;

    const [first] = segments;
    if (EVOLUTION_ROOTS.has(first)) {
        if (first === 'instance') {
            // `/instance/create` e `/instance/fetchInstances` são administrativas.
            if (segments.length < 3) return null;
            if (!INSTANCE_SCOPED_ACTIONS.has(segments[1])) return null;
            const name = segments[2];
            return name || null;
        }
        // Demais raízes Evolution terminam com `/:instance`.
        const name = segments[segments.length - 1];
        return segments.length >= 2 && name ? name : null;
    }
    if (NATIVE_ADMIN_ROOTS.has(first)) return null;
    // Rotas nativas: `/:sessionId/...` (identifier no primeiro segmento).
    return segments.length >= 2 ? first : null;
}

/**
 * Lê a apiKey configurada para uma sessão em `session_settings.json`.
 * Lazy para não carregar o domínio de sessões no boot/testes que só montam HTTP.
 * @param {string} sessionId
 * @returns {string|null}
 */
function getConfiguredSessionApiKey(sessionId) {
    try {
        const { getSessionApiKey } = require('./whatsapp/persistence');
        return getSessionApiKey(sessionId);
    } catch (_) {
        return null;
    }
}

/**
 * Valida a chave fornecida contra a apiKey da sessão alvo da requisição.
 * Comparação em tempo constante. Sem identificador na rota ou sem apiKey
 * configurada, retorna `false` (chave de sessão não se aplica).
 * @param {string} provided
 * @param {string|null} sessionId
 * @returns {boolean}
 */
function isValidSessionApiKey(provided, sessionId) {
    if (!provided || !sessionId) return false;
    const sessionKey = getConfiguredSessionApiKey(sessionId);
    if (!sessionKey) return false;
    return safeEqual(sessionKey, provided);
}

// Middleware. `skip(req)` opcional isenta rotas que têm autenticação própria
// (ex.: stream SSE, que aceita header ou token efêmero de uso único).
//
// P3-3C: além das chaves admin globais (`API_KEYS`/`API_KEY`, aceitas em
// qualquer rota), aceita uma `apiKey` por sessão (`session_settings.json`),
// restrita ESTRITAMENTE às rotas da própria `:sessionId`/`:instance`.
function apiKeyAuth(options = {}) {
    const skip = options.skip;
    return (req, res, next) => {
        if (typeof skip === 'function' && skip(req)) return next();

        const keys = getApiKeys();

        if (keys.length === 0) {
            if (isProduction()) {
                return res.status(503).json({
                    success: false,
                    error: 'API key não configurada no servidor. Defina API_KEY ou API_KEYS em NODE_ENV=production.'
                });
            }
            // Sem chave admin: em dev/teste permanece aberto. Uma chave de sessão
            // válida para a rota também é aceita explicitamente.
            return next();
        }

        const provided = extractKey(req);
        if (!provided) {
            return res.status(401).json({ success: false, error: 'API key ausente. Envie em x-api-key ou Authorization: Bearer.' });
        }

        if (isValidApiKey(provided)) return next();
        if (isValidSessionApiKey(provided, extractIdentifier(req))) return next();

        return res.status(401).json({ success: false, error: 'API key inválida.' });
    };
}

/**
 * Loga erro crítico no boot quando produção roda sem API key configurada.
 * @returns {boolean} true quando a configuração ausente foi detectada.
 */
function logProductionApiKeyStatus({ env = process.env, logError = console.error } = {}) {
    if (isProduction(env) && getApiKeys(env).length === 0) {
        logError(
            '[security] ERRO CRÍTICO: NODE_ENV=production sem API_KEY/API_KEYS. ' +
            'As rotas de API responderão HTTP 503 até que uma chave seja configurada.'
        );
        return true;
    }
    return false;
}

module.exports = {
    apiKeyAuth,
    getApiKeys,
    extractKey,
    isValidApiKey,
    isValidSessionApiKey,
    extractIdentifier,
    isProduction,
    logProductionApiKeyStatus
};
