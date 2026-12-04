'use strict';

const multer = require('multer');

const upload = multer({ dest: 'uploads/' });

/**
 * Gera um middleware de exigência de conexão parametrizado pelo nome do
 * parâmetro de sessão e pelo rótulo da entidade usado nas mensagens de erro.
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
    upload
};
