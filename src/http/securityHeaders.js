'use strict';

/**
 * Cabeçalhos de segurança (helmet) — fase P2-2.
 *
 * Mantém a compatibilidade com o painel HTML/SSE existente:
 * - O painel (`public/*.html`) usa `<style>` e `<script>` INLINE e carrega fontes
 *   do Google Fonts → a CSP libera `'unsafe-inline'` e os hosts de fonte/CSS.
 * - A API JSON (`/api/*`, Evolution, raiz) e o stream SSE (`text/event-stream`)
 *   NÃO devem passar por CSP/COEP/x-frame-options etc. Esses middlewares são
 *   aplicados SOMENTE em respostas HTML (ver `selectiveSecurityHeaders`), de modo
 *   que requisições de `EvolutionApiService.php`, Laravel e o EventSource ficam
 *   com headers intactos.
 */

const helmet = require('helmet');

function isHtmlResponse(req, res) {
    const type = res.getHeader && res.getHeader('Content-Type');
    if (typeof type === 'string' && type.toLowerCase().includes('text/html')) return true;
    // Antes do cabeçalho ser definido, decide pelo caminho das páginas públicas.
    const path = String(req.path || '');
    return path === '/docs' || path === '/' || path.endsWith('.html');
}

// CSP compatível com painel inline + Google Fonts.
const CONTENT_SECURITY_POLICY = {
    useDefaults: true,
    directives: {
        'default-src': ["'self'"],
        'script-src': ["'self'", "'unsafe-inline'"],
        'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        'font-src': ["'self'", 'https://fonts.gstatic.com', 'data:'],
        'img-src': ["'self'", 'data:', 'blob:', 'https:'],
        'connect-src': ["'self'"],
        'object-src': ["'none'"],
        'frame-ancestors': ["'self'"],
        'base-uri': ["'self'"]
    }
};

/**
 * Aplica helmet com CSP apenas em respostas HTML. `helmet()` monta os headers e
 * delega; aqui filtramos antes de chamar o helmet para não afetar API/SSE.
 */
function selectiveSecurityHeaders() {
    const full = helmet({
        contentSecurityPolicy: CONTENT_SECURITY_POLICY,
        // O painel pode ser embutido em iframes same-origin do próprio painel.
        crossOriginEmbedderPolicy: false,
        // Fontes/mídia podem vir de Google Fonts (cross-origin).
        crossOriginResourcePolicy: { policy: 'cross-origin' },
        referrerPolicy: { policy: 'no-referrer' }
    });
    // Headers leves que não interferem em API/SSE (nenhum muda o corpo).
    const light = helmet({
        contentSecurityPolicy: false,
        crossOriginEmbedderPolicy: false,
        crossOriginResourcePolicy: { policy: 'cross-origin' },
        referrerPolicy: { policy: 'no-referrer' }
    });

    return function securityHeadersMiddleware(req, res, next) {
        if (isHtmlResponse(req, res)) return full(req, res, next);
        return light(req, res, next);
    };
}

module.exports = {
    CONTENT_SECURITY_POLICY,
    isHtmlResponse,
    selectiveSecurityHeaders,
    helmetMiddleware: selectiveSecurityHeaders()
};
