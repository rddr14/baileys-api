'use strict';

/**
 * Validação de identificador nas rotas Evolution registradas na raiz por
 * `src/server.js` (`app.use(requireApiKey, evolutionRoutes)`).
 *
 * Para `:instance` inválido responde 400 (sem stacktrace e sem tocar no
 * domínio). Instâncias válidas seguem para `next()`, preservando o contrato
 * original das rotas.
 */

const { createValidateSessionParam } = require('../http/middlewares');
const { createUrlGuardSessionId } = require('../http/sessionUrlGuard');
const { SESSION_ID_REGEX } = require('../utils/sessionId');

const INSTANCE_PARAM = ':instance';

const ROUTE_TABLE = [
    ['get', `/instance/connect/${INSTANCE_PARAM}`],
    ['get', `/instance/connectionState/${INSTANCE_PARAM}`],
    ['delete', `/instance/logout/${INSTANCE_PARAM}`],
    ['delete', `/instance/delete/${INSTANCE_PARAM}`],
    ['put', `/instance/update/${INSTANCE_PARAM}`],
    ['get', `/webhook/find/${INSTANCE_PARAM}`],
    ['post', `/webhook/set/${INSTANCE_PARAM}`],
    ['post', `/chat/whatsappNumbers/${INSTANCE_PARAM}`],
    ['post', `/chat/sendPresence/${INSTANCE_PARAM}`],
    ['post', `/chat/markMessageAsRead/${INSTANCE_PARAM}`],
    ['post', `/chat/markChatUnread/${INSTANCE_PARAM}`],
    ['post', `/chat/findChats/${INSTANCE_PARAM}`],
    ['post', `/chat/findContacts/${INSTANCE_PARAM}`],
    ['get', `/chat/findContacts/${INSTANCE_PARAM}`],
    ['post', `/chat/updateContact/${INSTANCE_PARAM}`],
    ['post', `/chat/syncContacts/${INSTANCE_PARAM}`],
    ['post', `/chat/fetchHistoryOnDemand/${INSTANCE_PARAM}`],
    ['post', `/chat/saveContactOnDevice/${INSTANCE_PARAM}`],
    ['post', `/chat/findMessages/${INSTANCE_PARAM}`],
    ['post', `/chat/getBase64FromMediaMessage/${INSTANCE_PARAM}`],
    ['post', `/chat/fetchProfilePictureUrl/${INSTANCE_PARAM}`],
    ['get', `/group/fetchAllGroups/${INSTANCE_PARAM}`],
    ['get', `/group/participants/${INSTANCE_PARAM}`],
    ['post', `/group/updateParticipant/${INSTANCE_PARAM}`],
    ['get', `/label/findLabels/${INSTANCE_PARAM}`],
    ['post', `/label/handleLabel/${INSTANCE_PARAM}`],
    ['post', `/message/sendText/${INSTANCE_PARAM}`],
    ['post', `/message/sendMedia/${INSTANCE_PARAM}`],
    ['post', `/message/sendWhatsAppAudio/${INSTANCE_PARAM}`],
    ['post', `/message/sendLocation/${INSTANCE_PARAM}`],
    ['post', `/message/sendContact/${INSTANCE_PARAM}`],
    ['post', `/message/sendPoll/${INSTANCE_PARAM}`],
    ['post', `/message/reaction/${INSTANCE_PARAM}`],
    ['post', `/message/forwardMessage/${INSTANCE_PARAM}`],
    ['post', `/message/forwardMessages/${INSTANCE_PARAM}`],
    ['post', `/message/sendStatus/${INSTANCE_PARAM}`],
    ['post', `/chat/updateProfileStatus/${INSTANCE_PARAM}`],
    ['post', `/chat/fetchProfileStatus/${INSTANCE_PARAM}`],
    ['post', `/message/sendButtons/${INSTANCE_PARAM}`]
];

/**
 * Registra os validadores no `app` recebido. Deve ser montado ANTES de
 * `app.use(requireApiKey, evolutionRoutes)`.
 */
function registerEvolutionValueRoutes(app) {
    const validate = createValidateSessionParam({ paramName: 'instance', entityLabel: 'Instância' });
    const guard = createUrlGuardSessionId({ entityLabel: 'Instância' });
    for (const [method, routePath] of ROUTE_TABLE) {
        app[method](routePath, guard, validate);
    }
}

module.exports = { registerEvolutionValueRoutes, ROUTE_TABLE };
