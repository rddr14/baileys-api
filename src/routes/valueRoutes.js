'use strict';

/**
 * Espelho das rotas nativas com `:sessionId` na raiz (sem prefixo `/api`).
 *
 * Em produção `src/server.js` monta `src/routes` apenas sob `/api`; porém
 * alguns clientes/testes usam os mesmos caminhos na raiz. Estas rotas existem
 * somente para garantir a MESMA validação de identificador (HTTP 400 sem
 * stacktrace e sem tocar no filesystem) fora do prefixo `/api`.
 *
 * Não são exportadas por `src/routes` para não alterar o snapshot de contrato.
 */

const { createValidateSessionParam } = require('../http/middlewares');
const { createUrlGuardSessionId } = require('../http/sessionUrlGuard');
const { SESSION_ID_REGEX } = require('../utils/sessionId');

const PARAM = '/:sessionId';

// Mesmos métodos/caminhos dos routers nativos, com o parâmetro estrito.
const ROUTE_TABLE = [
    ['post', `${PARAM}/start`],
    ['get', `${PARAM}/status`],
    ['get', `${PARAM}/qr`],
    ['post', `${PARAM}/logout`],
    ['delete', `${PARAM}/session`],
    ['get', `${PARAM}/webhook`],
    ['post', `${PARAM}/webhook`],
    ['delete', `${PARAM}/webhook`],
    ['get', `${PARAM}/online-status`],
    ['put', `${PARAM}/online-status`],
    ['get', `${PARAM}/button-settings`],
    ['put', `${PARAM}/button-settings`],
    ['get', `${PARAM}/check-number`],
    ['get', `${PARAM}/profile/:phone`],
    ['post', `${PARAM}/messages/text`],
    ['post', `${PARAM}/presence`],
    ['post', `${PARAM}/messages/location`],
    ['post', `${PARAM}/messages/poll`],
    ['post', `${PARAM}/messages/contact`],
    ['post', `${PARAM}/messages/react`],
    ['post', `${PARAM}/messages/read`],
    ['get', `${PARAM}/messages/download-media/:messageId`],
    ['get', `${PARAM}/chats`],
    ['post', `${PARAM}/chats/mark-unread`],
    ['post', `${PARAM}/chats/fetch-history`],
    ['get', `${PARAM}/contacts`],
    ['post', `${PARAM}/contacts/update`],
    ['post', `${PARAM}/contacts/sync`],
    ['post', `${PARAM}/contacts/save-device`],
    ['get', `${PARAM}/groups`],
    ['get', `${PARAM}/groups/:groupJid`],
    ['get', `${PARAM}/groups/:groupJid/participants`],
    ['post', `${PARAM}/groups/create`],
    ['post', `${PARAM}/groups/:groupJid/participants`],
    ['get', `${PARAM}/labels`],
    ['post', `${PARAM}/labels/create`],
    ['delete', `${PARAM}/labels/:labelId`],
    ['post', `${PARAM}/labels/chat/add`],
    ['post', `${PARAM}/labels/chat/remove`],
    ['post', `${PARAM}/labels/message/add`],
    ['post', `${PARAM}/labels/message/remove`],
    ['post', `${PARAM}/catalog`],
    ['post', `${PARAM}/collections`],
    ['post', `${PARAM}/product-create`],
    ['post', `${PARAM}/product-update`],
    ['post', `${PARAM}/product-delete`],
    ['post', `${PARAM}/status/text`],
    ['post', `${PARAM}/status/delete`],
    ['delete', `${PARAM}/status/:messageId`],
    ['get', `${PARAM}/status/list`],
    ['post', `${PARAM}/status/read`],
    ['post', `${PARAM}/status/react`],
    ['get', `${PARAM}/status/privacy`],
    ['put', `${PARAM}/status/privacy`],
    ['post', `${PARAM}/status/privacy`],
    ['post', `${PARAM}/profile/status`],
    ['put', `${PARAM}/profile/status`],
    ['get', `${PARAM}/profile/status`],
    ['get', `${PARAM}/profile/status/:phone`],
    ['post', `${PARAM}/profile/status/fetch`],
    ['post', `${PARAM}/messages/buttons`],
    ['post', `${PARAM}/messages/copy`]
];

/**
 * Registra as rotas espelhadas no `app` recebido. Todas respondem 404 padrão
 * (sem tocar no domínio), exceto identificadores inválidos, que recebem 400.
 */
function registerValueRoutes(app) {
    const validate = createValidateSessionParam({ paramName: 'sessionId', entityLabel: 'Sessão' });
    const guard = createUrlGuardSessionId({ entityLabel: 'Sessão' });
    const handler = (req, res) => res.status(404).json({ error: 'Rota não encontrada fora do prefixo /api.' });
    for (const [method, routePath] of ROUTE_TABLE) {
        app[method](routePath, guard, validate, handler);
    }
}

module.exports = { registerValueRoutes, ROUTE_TABLE };
