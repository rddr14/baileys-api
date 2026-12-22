'use strict';

/**
 * Composição do app Express (fase P0-3).
 *
 * Mantida separada de `src/server.js` para permitir testes HTTP sem disparar
 * auto-conexão de sessões, listeners de processo ou `app.listen`.
 *
 * Ordem preservada: middlewares globais → arquivos públicos → rotas públicas
 * (`/health`, `/docs`) → gate único de API key + árvores de roteamento
 * (`src/http/mounts.js`).
 */

const express = require('express');
const path = require('path');
const { getApiKeys } = require('./apiKeyAuth');
const { createCorsMiddleware } = require('./http/cors');
const { uploadErrorHandler } = require('./http/uploads');
const { mountRoutes } = require('./http/mounts');
const { createRequestContextMiddleware } = require('./http/requestContext');
const { selectiveSecurityHeaders } = require('./http/securityHeaders');
const { resolveTrustProxy } = require('./http/rateLimit');
const { buildLivenessBody, buildReadinessBody } = require('./routes/health');

function createApp() {
    const app = express();
    const JSON_BODY_LIMIT = process.env.JSON_BODY_LIMIT || '25mb';

    // P2-2: respeita proxies reais (TRUST_PROXY) para rate limiting por IP.
    app.set('trust proxy', resolveTrustProxy());

    // Correlação de requisições (P1-3): X-Request-Id + log de acesso.
    app.use(createRequestContextMiddleware());
    // P2-2: cabeçalhos de segurança (helmet) sem quebrar painel HTML/SSE/API.
    app.use(selectiveSecurityHeaders());
    app.use(createCorsMiddleware());
    app.use(express.json({ limit: JSON_BODY_LIMIT }));
    app.use(express.urlencoded({ extended: true, limit: JSON_BODY_LIMIT, parameterLimit: 10000 }));
    // Erros do multer (LIMIT_FILE_SIZE → 413 JSON); demais erros seguem o fluxo padrão.
    app.use(uploadErrorHandler);

    // Arquivos estáticos e rotas públicas ficam antes do gate de autenticação.
    app.use(express.static(path.join(__dirname, '../public')));

    // Health check sempre aberto (não exige API key). Liveness leve (P1-3):
    // expõe `uptimeSec`/`timestamp` e responde 503 durante o desligamento.
    app.get('/health', (req, res) => {
        // Getter lazy: evita carregar o domínio de sessões no boot/testes que só
        // montam o app HTTP.
        const { isShuttingDown } = require('./whatsapp/lifecycle');
        const shutting = Boolean(isShuttingDown);
        const body = buildLivenessBody({ isShuttingDown: shutting, apiKeyRequired: getApiKeys().length > 0 });
        res.status(shutting ? 503 : 200).json(body);
    });

    // Readiness (P3-2C): público, verifica shutdown, acesso ao `UPLOADS_DIR` e
    // saúde do SQLite. Dependências lazy (evitam carregar domínio no boot/testes).
    app.get('/ready', (req, res) => {
        const { isShuttingDown } = require('./whatsapp/lifecycle');
        const { getUploadsDir } = require('./utils/uploadCleanup');
        const { db } = require('./globalDirectory');
        const body = buildReadinessBody({
            isShuttingDown: Boolean(isShuttingDown),
            uploadsDir: getUploadsDir(),
            checkSqlite: () => {
                db.prepare('SELECT 1 AS ok').get();
                return true;
            }
        });
        res.status(body.success ? 200 : 503).json(body);
    });

    // Rota amigável para a Documentação RESTful
    app.get('/docs', (req, res) => {
        res.sendFile(path.join(__dirname, '../public/docs.html'));
    });
    // Gate único de API key + rotas nativas, Evolution e espelhos de raiz (P0-1).
    mountRoutes(app);

    return app;
}

module.exports = { createApp };
