'use strict';

/**
 * Montagem das árvores de roteamento (fase P0-3).
 *
 * Um ÚNICO `apiKeyAuth` é montado como gate global em `app.use` antes das
 * árvores. Os routers não aplicam o middleware novamente (sem dupla execução
 * em mounts encadeados como `/api` + Evolution + raiz). Mantido separado de
 * `src/app.js` para ser reutilizado por testes de auth/duplicidade.
 */

const routes = require('../routes');
const evolutionRoutes = require('../evolutionRoutes');
const { apiKeyAuth } = require('../apiKeyAuth');
const { registerValueRoutes } = require('../routes/valueRoutes');
const { registerEvolutionValueRoutes } = require('../evolution/valueRoutes');
const { isSseSelfAuthenticatedRequest } = require('../routes/sse');

// Instância única criada no carregamento do módulo. O proxy `defaultExport`
// permite que a factory seja trocada em testes (spy) sem mutar a instância já
// montada, ao mesmo tempo que mantém `apiKeyAuth` como export factory padrão.
let apiKeyAuthFactory = apiKeyAuth;
const defaultExport = function apiKeyAuth(options) {
    return apiKeyAuthFactory(options);
};
defaultExport.isGate = true;

const requireApiKey = defaultExport({ skip: isSseSelfAuthenticatedRequest });

function mountRoutes(app) {
    // Gate único de autenticação para nativas, Evolution e espelhos de raiz.
    // Stream/token SSE têm autenticação própria (header ou token efêmero).
    app.use(requireApiKey);

    // Rotas de compatibilidade de raiz (P0-1): mesma validação de identificador.
    registerValueRoutes(app);
    registerEvolutionValueRoutes(app);

    // Rotas nativas e camada Evolution (100% de compatibilidade com clientes).
    app.use('/api', routes);
    app.use(evolutionRoutes);
    app.use('/api', evolutionRoutes);
}

/** Apenas para testes: substitui a factory usada para criar o gate. */
function setApiKeyAuthFactory(factory) {
    apiKeyAuthFactory = typeof factory === 'function' ? factory : apiKeyAuth;
}

function resetApiKeyAuthFactory() {
    apiKeyAuthFactory = apiKeyAuth;
}

module.exports = {
    mountRoutes,
    requireApiKey,
    setApiKeyAuthFactory,
    resetApiKeyAuthFactory
};
