const crypto = require('crypto');

// Autenticação por API Key opcional.
// - Se NENHUMA chave estiver cadastrada (via API_KEYS ou API_KEY), a API roda aberta (como hoje).
// - Se houver chave(s) cadastrada(s), todas as rotas protegidas passam a exigir a chave.
// A chave é aceita em: header 'x-api-key', 'apikey' ou 'Authorization: Bearer <key>'.

function getApiKeys() {
    const raw = [process.env.API_KEYS, process.env.API_KEY]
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

// Middleware. `skip(path)` opcional retorna true para isentar a rota.
function apiKeyAuth(options = {}) {
    const skip = options.skip;
    return (req, res, next) => {
        const keys = getApiKeys();
        if (keys.length === 0) return next(); // sem chave cadastrada => aberto
        if (typeof skip === 'function' && skip(req)) return next();

        const provided = extractKey(req);
        if (!provided) {
            return res.status(401).json({ success: false, error: 'API key ausente. Envie em x-api-key ou Authorization: Bearer.' });
        }

        const valid = keys.some((k) => safeEqual(k, provided));
        if (!valid) {
            return res.status(403).json({ success: false, error: 'API key inválida.' });
        }

        return next();
    };
}

module.exports = { apiKeyAuth, getApiKeys };
