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

function createApp() {
    const app = express();
    const JSON_BODY_LIMIT = process.env.JSON_BODY_LIMIT || '25mb';

    app.use(createCorsMiddleware());
    app.use(express.json({ limit: JSON_BODY_LIMIT }));
    app.use(express.urlencoded({ extended: true, limit: JSON_BODY_LIMIT, parameterLimit: 10000 }));
    // Erros do multer (LIMIT_FILE_SIZE → 413 JSON); demais erros seguem o fluxo padrão.
    app.use(uploadErrorHandler);

    // Arquivos estáticos e rotas públicas ficam antes do gate de autenticação.
    app.use(express.static(path.join(__dirname, '../public')));

    // Health check sempre aberto (não exige API key)
    app.get('/health', (req, res) => {
        res.json({ success: true, status: 'ok', apiKeyRequired: getApiKeys().length > 0 });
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
