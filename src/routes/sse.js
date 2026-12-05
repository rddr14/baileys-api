const express = require('express');
const router = express.Router();
const { getApiKeys, extractKey, isValidApiKey, isProduction, apiKeyAuth } = require('../apiKeyAuth');
const { issueSseToken, consumeSseToken, SSE_TOKEN_TTL_MS } = require('../http/sseTokens');
const {
    addSseClient,
    removeByResponse,
    hasSseCapacity,
    getSseMaxClients
} = require('../http/sseClients');
const { authLimiter } = require('../http/rateLimit');

// ==========================================
// 0. SSE HUB DE ATENDIMENTO EM TEMPO REAL
// ==========================================

const atendimentoSseClients = new Set();

// Caminhos montados em `/api` que têm autenticação própria e, por isso, são
// pulados pelo gate global para não executar `apiKeyAuth` duas vezes:
// - stream: aceita header de API key OU token efêmero (`?sseToken=`);
// - sse-token: protegido pelo `apiKeyAuth()` declarado na própria rota.
const SSE_SELF_AUTH_PATHS = new Set([
    '/api/atendimento-events/stream',
    '/api/sse-token'
]);

function isSseSelfAuthenticatedRequest(req) {
    if (!req || typeof req.path !== 'string') return false;
    const path = req.path.replace(/\/+$/, '') || '/';
    return SSE_SELF_AUTH_PATHS.has(path);
}

function broadcastAtendimentoSse(payload) {
    const dataStr = `event: atendimento\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const clientRes of atendimentoSseClients) {
        try {
            clientRes.write(dataStr);
        } catch (_) {
            atendimentoSseClients.delete(clientRes);
            removeByResponse(clientRes);
        }
    }
}

/**
 * Auth exclusiva do stream SSE:
 * - header padrão de API key (clientes server-to-server) OU
 * - `?sseToken=<token efêmero de uso único>` (EventSource do browser).
 * A API_KEY permanente NUNCA é aceita na query string.
 * Fail-closed em produção quando nenhuma chave está configurada.
 */
function requireSseAuth(req, res, next) {
    const keys = getApiKeys();
    if (keys.length === 0) {
        if (isProduction()) {
            return res.status(503).json({
                success: false,
                error: 'API key não configurada no servidor. Defina API_KEY ou API_KEYS em NODE_ENV=production.'
            });
        }
        return next(); // dev/teste sem chave: mantém aberto para o painel local
    }

    const headerKey = extractKey(req);
    if (headerKey) {
        if (isValidApiKey(headerKey)) return next();
        return res.status(401).json({ success: false, error: 'API key inválida.' });
    }

    const token = typeof req.query.sseToken === 'string' ? req.query.sseToken : null;
    if (token && consumeSseToken(token)) return next();

    return res.status(401).json({
        success: false,
        error: 'Autenticação SSE ausente ou inválida. Use POST /api/sse-token (token de uso único) ou o header x-api-key.'
    });
}

// Emite um token efêmero de uso único para o EventSource do painel.
// Autenticada explicitamente por `apiKeyAuth()` aqui (o gate global pula esta
// rota para não rodar o middleware duas vezes). Em produção sem chave a própria
// `apiKeyAuth` responde HTTP 503 (fail-closed).
router.post('/sse-token', authLimiter, apiKeyAuth(), (req, res) => {
    const keys = getApiKeys();
    const { token, expiresAt } = issueSseToken();
    return res.json({
        success: true,
        token,
        expiresIn: Math.floor(SSE_TOKEN_TTL_MS / 1000),
        expiresAt,
        apiKeyRequired: keys.length > 0
    });
});

router.get('/atendimento-events/stream', requireSseAuth, (req, res) => {
    // P2-2: limite de conexões SSE simultâneas (SSE_MAX_CLIENTS, default seguro).
    // Responde 429 antes de abrir o stream e sem registar listeners.
    if (!hasSseCapacity()) {
        return res.status(429).json({
            success: false,
            error: 'Limite de conexões SSE simultâneas atingido.',
            code: 'SSE_MAX_CLIENTS',
            maxClients: getSseMaxClients()
        });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
        res.flushHeaders();
    }

    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, timestamp: Date.now() })}\n\n`);
    atendimentoSseClients.add(res);

    const heartbeat = setInterval(() => {
        try {
            res.write(`: heartbeat ${Date.now()}\n\n`);
        } catch (_) {
            cleanup();
        }
    }, 25000);

    // P1-1: registra a conexão no rastreador compartilhado para o shutdown
    // encerrá-la imediatamente (sem travar em `server.close()`).
    addSseClient(res, heartbeat);

    // P2-2: liberação limpa e IDEMPOTENTE no `close`/desconexão — sem vazamento
    // de listeners (once) nem de sockets (remove do set e do rastreador).
    let cleaned = false;
    function cleanup() {
        if (cleaned) return;
        cleaned = true;
        clearInterval(heartbeat);
        atendimentoSseClients.delete(res);
        removeByResponse(res);
    }

    req.once('close', cleanup);
    res.once('close', cleanup);
    res.once('finish', cleanup);
});

router.post('/atendimento-events/emit', (req, res) => {
    const body = req.body || {};
    const payload = {
        event: body.event || 'updated',
        atendimento_id: body.atendimento_id || null,
        session: body.session || null,
        phone: body.phone || null,
        timestamp: body.timestamp || Date.now(),
        payload: body.payload || {}
    };
    broadcastAtendimentoSse(payload);
    res.json({ success: true, clients: atendimentoSseClients.size });
});

module.exports = router;
module.exports.isSseSelfAuthenticatedRequest = isSseSelfAuthenticatedRequest;
module.exports.requireSseAuth = requireSseAuth;
