const whatsapp = require('../whatsapp');
const { createRequireConnection } = require('../http/middlewares');
const { resolveJid: resolveJidHelper } = require('../http/jid');
const { resolveQuotedOption: resolveQuotedOptionHelper } = require('../http/messagePreview');

// Helpers compartilhados pelos sub-routers de src/evolution/*.
// Parametrizados para o contrato Evolution (param `instance`, resolveJid com fallback).

const requireConnection = createRequireConnection(
    { paramName: 'instance', entityLabel: 'Instância' },
    { getSocket: whatsapp.getSocket, getStatus: whatsapp.getStatus }
);

async function resolveJid(sock, number) {
    return resolveJidHelper(sock, number, { strict: false });
}

function resolveQuotedOption(instance, jid, reqBody) {
    return resolveQuotedOptionHelper(whatsapp.getStore, instance, jid, reqBody);
}

module.exports = {
    whatsapp,
    requireConnection,
    resolveJid,
    resolveQuotedOption
};
