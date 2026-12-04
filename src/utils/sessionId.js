'use strict';

const path = require('path');

/**
 * Identificador de sessão/instância aceito pelo sistema.
 * Estrito o suficiente para impedir path traversal, separadores de diretório,
 * caracteres codificados (`%2e`), espaços e payloads longos.
 */
const SESSION_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

// Identificador "parecido" com sessão mas inválido (vazio, com `%`, `/`, `\`,
// `.`, espaço ou longo demais). Usado apenas na camada HTTP como fallback no
// nível do agregador, para não depender de formato de rota do Express 5.
const LOOSE_SESSION_ID_REGEX = /^(?=.{1,64}$)[^/\\%\s]+$/;

/**
 * @param {unknown} id
 * @returns {boolean} true se `id` é uma string com formato válido de sessão.
 */
function isValidSessionId(id) {
    return typeof id === 'string' && SESSION_ID_REGEX.test(id);
}

/**
 * @param {unknown} id
 * @returns {boolean} true se `id` é string não vazia (1–64), sem `%`, `/`, `\`
 * ou espaço — ou seja, um identificador inseguro que deve virar 400.
 */
function isLooseSessionId(id) {
    return typeof id === 'string' && id.length > 0 && LOOSE_SESSION_ID_REGEX.test(id);
}

/**
 * Valida o identificador e lança erro explícito quando inválido.
 * @param {unknown} id
 * @param {string} [label] nome do campo para compor a mensagem de erro.
 * @returns {string} o próprio id (validado).
 */
function assertValidSessionId(id, label = 'sessionId') {
    if (!isValidSessionId(id)) {
        const error = new Error(
            `${label} inválido: use de 1 a 64 caracteres alfanuméricos, "_" ou "-".`
        );
        error.code = 'INVALID_SESSION_ID';
        error.status = 400;
        throw error;
    }
    return id;
}

/**
 * Resolve `segments` dentro de `baseDir` e garante que o caminho final
 * permaneça estritamente dentro de `baseDir` (sem escape por `..`, `/`
 * absoluto ou separadores do Windows).
 *
 * @param {string} baseDir diretório base (absoluto ou relativo).
 * @param {...string} segments segmentos relativos a juntar.
 * @returns {string} caminho absoluto e contido em `baseDir`.
 */
function resolveInsideBase(baseDir, ...segments) {
    if (typeof baseDir !== 'string' || baseDir.length === 0) {
        throw new Error('resolveInsideBase: baseDir inválido.');
    }

    const resolvedBase = path.resolve(baseDir);
    const resolvedTarget = path.resolve(resolvedBase, ...segments.map(String));

    if (resolvedTarget === resolvedBase) {
        throw new Error('resolveInsideBase: caminho aponta para a própria base.');
    }

    const withSeparator = resolvedBase.endsWith(path.sep) ? resolvedBase : resolvedBase + path.sep;
    if (!resolvedTarget.startsWith(withSeparator)) {
        const error = new Error('Caminho inválido: tentativa de escape do diretório base detectada.');
        error.code = 'PATH_ESCAPE';
        error.status = 400;
        throw error;
    }

    return resolvedTarget;
}

module.exports = {
    SESSION_ID_REGEX,
    LOOSE_SESSION_ID_REGEX,
    isValidSessionId,
    isLooseSessionId,
    assertValidSessionId,
    resolveInsideBase
};
