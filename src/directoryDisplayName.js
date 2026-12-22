'use strict';

/**
 * FONTE ÚNICA da prioridade de resolução de nomes (fase 5 — leitura-deterministica).
 *
 * Módulo PURO (sem banco, sem I/O, sem dependências internas) para poder ser
 * consumido por `globalDirectory.js`, `whatsapp/identities.js`,
 * `whatsapp/contactsBatch.js` e `services/contacts.js` sem criar ciclos.
 * `whatsapp/identities.js` reexporta `resolveDisplayName` como helper oficial.
 *
 * Entradas:
 * - `sessionContact`: contato em MEMÓRIA da sessão (`{ name, notify }` do store).
 * - `sessionDir`: linha da sessão em `session_contacts`
 *   (`addressbook_name`/`crm_name`; TTL já filtrado no SQL).
 * - `globalDir`: fatos globais da conta em `identities`
 *   (`verified_name`/`push_name`).
 *
 * Ordem EXATA: nome manual da sessão → agenda da sessão → CRM da sessão →
 * nome verificado global → pushName da sessão → pushName global → `null`.
 * Qualquer rota/serviço que exiba nome de terceiro DEVE passar por aqui.
 */

function resolveDisplayName({ sessionContact, sessionDir, globalDir } = {}) {
    return sessionContact?.name
        || sessionDir?.addressbook_name
        || sessionDir?.crm_name
        || globalDir?.verified_name
        || sessionContact?.notify
        || globalDir?.push_name
        || null;
}

module.exports = { resolveDisplayName };

/**
 * Projeção SNAPSHOT (objeto plano, chaves do SQL do helper) do contato privado
 * da sessão. Aceita a linha de `session_contacts` (`snake_case`) ou a identidade
 * mesclada por `globalDirectory.resolveIdentity` (`camelCase`).
 */
function toSessionDirView(source) {
    if (source === null || source === undefined) return null;
    const read = (a, b) => (source[a] !== undefined ? source[a] : source[b]);
    return {
        addressbook_name: read('addressbook_name', 'addressbookName') || null,
        crm_name: read('crm_name', 'crmName') || null
    };
}

/**
 * Projeção SNAPSHOT dos fatos globais da conta (`identities`) para o helper:
 * `verified_name`/`push_name` (aceita a linha SQL ou a identidade camelCase).
 */
function toGlobalDirView(source) {
    if (source === null || source === undefined) return null;
    const read = (a, b) => (source[a] !== undefined ? source[a] : source[b]);
    return {
        verified_name: read('verified_name', 'verifiedName') || null,
        push_name: read('push_name', 'pushName') || null
    };
}

module.exports = { resolveDisplayName, toSessionDirView, toGlobalDirView };
