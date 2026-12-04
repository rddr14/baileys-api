'use strict';

const multer = require('multer');
const { isValidSessionId } = require('../utils/sessionId');

const upload = multer({ dest: 'uploads/' });

/**
 * Middleware que valida o formato de `req.params[paramName]` antes de qualquer
 * acesso ao domínio ou ao filesystem. Responde 400 sem stacktrace.
 */
function createValidateSessionParam({ paramName, entityLabel }) {
    return function validateSessionParam(req, res, next) {
        const value = req.params[paramName];
        if (value !== undefined && !isValidSessionId(value)) {
            return res.status(400).json({
                error: `${entityLabel} ID inválido: use de 1 a 64 caracteres alfanuméricos, "_" ou "-".`
            });
        }
        next();
    };
}

/**
 * Gera um middleware de exigência de conexão parametrizado pelo nome do
 * parâmetro de sessão e pelo rótulo da entidade usado nas mensagens de erro.
 * O formato do identificador é validado antes de qualquer acesso à sessão.
 *
 * As funções de acesso ao domínio são injetadas para manter `src/http/*`
 * livre de dependências de domínio:
 *
 * - routes.js:        createRequireConnection({ paramName: 'sessionId', entityLabel: 'Sessão' }, { getSocket, getStatus })
 * - evolutionRoutes.js: createRequireConnection({ paramName: 'instance', entityLabel: 'Instância' }, { getSocket, getStatus })
 */
function createRequireConnection({ paramName, entityLabel }, { getSocket, getStatus } = {}) {
    return function requireConnection(req, res, next) {
        const sessionId = req.params[paramName];
        if (!sessionId) {
            return res.status(400).json({ error: `${entityLabel} ID é obrigatório na URL.` });
        }
        if (!isValidSessionId(sessionId)) {
            return res.status(400).json({
                error: `${entityLabel} ID inválido: use de 1 a 64 caracteres alfanuméricos, "_" ou "-".`
            });
        }

        try {
            getSocket(sessionId);
            if (getStatus(sessionId) !== 'connected') {
                return res.status(503).json({ error: `${entityLabel} ${sessionId} não está conectada ao WhatsApp.` });
            }
            next();
        } catch (e) {
            return res.status(404).json({ error: e.message });
        }
    };
}

module.exports = {
    createRequireConnection,
    createValidateSessionParam,
    upload
};
