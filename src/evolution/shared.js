const whatsapp = require('../whatsapp');
const { createRequireConnection } = require('../http/middlewares');
const { resolveJid: resolveJidHelper } = require('../http/jid');
const { resolveQuotedOption: resolveQuotedOptionHelper } = require('../http/messagePreview');
const { assertValidSessionId, isValidSessionId } = require('../utils/sessionId');
const { sendInvalid } = require('../http/validation');
const { delayLimits } = require('../http/validationLimits');

// Helpers compartilhados pelos sub-routers de src/evolution/*.
// Parametrizados para o contrato Evolution (param `instance`, resolveJid com fallback).

const requireConnection = createRequireConnection(
    { paramName: 'instance', entityLabel: 'Instância' },
    { getSocket: whatsapp.getSocket, getStatus: whatsapp.getStatus }
);

const INVALID_INSTANCE_MESSAGE = 'Instância ID inválido: use de 1 a 64 caracteres alfanuméricos, "_" ou "-".';
/**
 * Middleware que valida `req.params.instance` antes de qualquer acesso ao
 * domínio/filesystem. Responde 400 sem stacktrace.
 */
function validateInstanceParam(req, res, next) {
    const instance = req.params.instance;
    if (instance !== undefined && !isValidSessionId(instance)) {
        return res.status(400).json({ error: INVALID_INSTANCE_MESSAGE });
    }
    next();
}

/**
 * Valida `instanceName` recebido no corpo da requisição (POST /instance/create).
 * Lança erro com `status = 400` quando inválido.
 */
function assertValidInstanceName(instanceName) {
    return assertValidSessionId(instanceName, 'instanceName');
}

async function resolveJid(sock, number) {
    if (typeof number !== 'string' && typeof number !== 'number') return null;
    return resolveJidHelper(sock, number, { strict: false });
}

function resolveQuotedOption(instance, jid, reqBody) {
    return resolveQuotedOptionHelper(whatsapp.getStore, instance, jid, reqBody);
}

module.exports = {
    whatsapp,
    requireConnection,
    validateInstanceParam,
    assertValidInstanceName,
    INVALID_INSTANCE_MESSAGE,
    sendInvalid,
    delayLimits,
    resolveJid,
    resolveQuotedOption
};
