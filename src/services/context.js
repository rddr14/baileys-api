'use strict';

/**
 * Helpers de contexto da Service Layer Compartilhada (P2-3).
 *
 * Objetivo: as rotas nativas (`src/routes/*`) e a camada Evolution
 * (`src/evolution/*`) passam a delegar a regra de negócio para `src/services/*`.
 * O service precisa de acesso ao socket/store/identidade da sessão, mas NÃO deve
 * importar a fachada `src/whatsapp.js` (evita ciclos e facilita testes).
 *
 * A dependência de domínio é INJETADA pelo adaptador de transporte:
 *
 *   createContext(whatsapp, sessionId) -> { sessionId, whatsapp, socket, store }
 *
 * Assim cada camada mantém seu próprio `whatsapp` (com os helpers de resolução
 * de JID/ofertas estritos ou tolerantes) sem duplicar regra de envio.
 */

/** Diretório inerte devolvido por `resolveDirectory` quando nada é injetado. */
const NOOP_DIRECTORY = Object.freeze({
    recordLidMapping() { return false; },
    resolveIdentity() { return null; }
});

function createContext(whatsapp, sessionId) {
    const api = whatsapp || {};
    return {
        sessionId,
        whatsapp: api,
        // Socket garantido pelo middleware `requireConnection`; resolvido aqui
        // para falhar cedo caso a sessão tenha caído entre o middleware e o handler.
        socket: typeof api.getSocket === 'function' ? api.getSocket(sessionId) : null,
        store: typeof api.getStore === 'function' ? api.getStore(sessionId) : null
    };
}

/** Diretório global de identidades (ou um stub inerte em testes). */
function resolveDirectory(whatsapp) {
    const dir = whatsapp && whatsapp.globalDirectory;
    return dir && typeof dir === 'object' ? dir : NOOP_DIRECTORY;
}

module.exports = {
    NOOP_DIRECTORY,
    createContext,
    resolveDirectory
};
