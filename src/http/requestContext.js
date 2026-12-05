'use strict';

/**
 * Correlação de requisições HTTP (fase P1-3).
 *
 * - Lê `x-request-id` (sanitizado) ou gera um UUID curto (`crypto.randomUUID`).
 * - Devolve o id no header de resposta `X-Request-Id`.
 * - Ao finalizar (`res.on('finish')`), loga `method`, rota, status e `durationMs`.
 *
 * Com `LOG_LEVEL=silent` (ex.: testes) não há ruído de log, mas o header
 * `X-Request-Id` continua sendo emitido (útil para correlação de erros).
 */

const crypto = require('crypto');
const { createLogger } = require('../utils/logger');

const REQUEST_ID_HEADER = 'x-request-id';
const MAX_REQUEST_ID_LENGTH = 128;
const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

/** Usa o id recebido quando seguro; senão gera um UUID (fallback curto). */
function resolveRequestId(incoming) {
    const raw = Array.isArray(incoming) ? incoming[0] : incoming;
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (trimmed && trimmed.length <= MAX_REQUEST_ID_LENGTH && SAFE_REQUEST_ID.test(trimmed)) {
            return trimmed;
        }
    }
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    return crypto.randomBytes(12).toString('hex');
}

/** Caminho sem query string (evita logar tokens SSE em URLs). */
function requestPath(req) {
    const original = req.originalUrl || req.url || '';
    const idx = original.indexOf('?');
    return idx === -1 ? original : original.slice(0, idx);
}

function createRequestContextMiddleware(options = {}) {
    const logger = options.logger || createLogger();
    const now = typeof options.now === 'function' ? options.now : Date.now;

    return function requestContext(req, res, next) {
        const start = now();
        const requestId = resolveRequestId(req.headers && req.headers[REQUEST_ID_HEADER]);
        req.id = requestId;
        try { res.setHeader('X-Request-Id', requestId); } catch (_) {}

        res.on('finish', () => {
            try {
                logger.info('http_request', {
                    requestId,
                    method: req.method,
                    path: requestPath(req),
                    status: res.statusCode,
                    durationMs: Math.max(0, now() - start)
                });
            } catch (_) {}
        });

        return next();
    };
}

module.exports = {
    REQUEST_ID_HEADER,
    resolveRequestId,
    requestPath,
    createRequestContextMiddleware
};
