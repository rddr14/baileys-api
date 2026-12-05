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

// Middleware. `skip(req)` opcional isenta rotas que têm autenticação própria
// (ex.: stream SSE, que aceita header ou token efêmero de uso único).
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
            return next(); // sem chave cadastrada em dev/teste => aberto
        }

        const provided = extractKey(req);
        if (!provided) {
            return res.status(401).json({ success: false, error: 'API key ausente. Envie em x-api-key ou Authorization: Bearer.' });
        }

        if (!isValidApiKey(provided)) {
            return res.status(401).json({ success: false, error: 'API key inválida.' });
        }

        return next();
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
    isProduction,
    logProductionApiKeyStatus
};
