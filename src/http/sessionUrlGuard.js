'use strict';

/**
 * Validação de identificador no nível do agregador/router.
 *
 * Montado com `router.use(guard)` no início de `src/routes.js` e
 * `src/evolutionRoutes.js`. Montado em `app` diretamente, deve vir antes do
 * router no prefixo (ex.: `app.use('/api', guard)`).
 *
 * Motivo: o Express 5 decodifica `req.url` em roteadores montados, mas NÃO em
 * middlewares de `app.use`; além disso `%2F` em URL chega intacto em
 * `req.originalUrl`. Por isso o guard combina:
 *  - `req.baseUrl + req.url` (path relativo ao router, já montado);
 *  - `req.url` isolado;
 *  - `req.originalUrl` (URL crua completa, preserva `%2F`/`%2e`).
 *
 * Qualquer segmento que pareça identificador inseguro (`.`/`..`, `%`, `/`, `\`,
 * espaços, >64 chars) resulta em 400 sem tocar no domínio.
 */

const { isValidSessionId } = require('../utils/sessionId');

function looksUnsafe(segment) {
    if (typeof segment !== 'string' || segment === '') return false;
    if (isValidSessionId(segment)) return false;
    if (/^\.+$/.test(segment)) return true;
    if (segment.length > 64) return true;
    return /[\\/%]/.test(segment) || /\s/.test(segment);
}

/**
 * Reconstrói a URL relativa com a menor quantidade de decodificação possível.
 * @param {{ originalUrl?: string, baseUrl?: string, url?: string }} req
 * @returns {string[]} URLs candidatas a inspecionar.
 */
function candidateUrls(req) {
    const candidates = [];
    const baseUrl = String(req.baseUrl || '');
    const url = String(req.url || '');
    const originalUrl = String(req.originalUrl || '');
    if (baseUrl && url) candidates.push(`${baseUrl}${url}`);
    if (url) candidates.push(url);
    if (originalUrl) candidates.push(originalUrl);
    return candidates;
}

/**
 * @param {string} reqUrl URL a inspecionar.
 * @returns {boolean} true se algum segmento parece identificador inseguro.
 */
function hasUnsafeSessionSegment(reqUrl) {
    const pathname = String(reqUrl || '').split('?')[0];
    return pathname
        .split('/')
        .some((segment) => !segment.startsWith(':') && looksUnsafe(segment));
}

/**
 * @param {{ entityLabel: string }} options
 * @returns {import('express').RequestHandler}
 */
function createUrlGuardSessionId({ entityLabel }) {
    return function urlGuardSessionId(req, res, next) {
        if (candidateUrls(req).some(hasUnsafeSessionSegment)) {
            return res.status(400).json({
                error: `${entityLabel} ID inválido: use de 1 a 64 caracteres alfanuméricos, "_" ou "-".`
            });
        }
        next();
    };
}

module.exports = {
    candidateUrls,
    hasUnsafeSessionSegment,
    createUrlGuardSessionId
};
