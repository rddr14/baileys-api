'use strict';

/**
 * ESLint mínimo (fase P3-1C / S-1).
 *
 * Objetivo: barrar `console.*` fora das exceções parametrizáveis e variáveis
 * importadas mas não usadas. Não é um style guide — só higiene de código,
 * então não usamos `eslint:recommended` (evita regras de estilo ruidosas).
 *
 * Exceções a `no-console`: `src/http/cors.js` e `src/apiKeyAuth.js` expõem
 * `sink`/`logError`/`warn` com `console.*` como default injetável (testável).
 */

const commonGlobals = {
    console: 'readonly',
    process: 'readonly',
    require: 'readonly',
    module: 'writable',
    exports: 'writable',
    __dirname: 'readonly',
    __filename: 'readonly',
    Buffer: 'readonly',
    setTimeout: 'readonly',
    clearTimeout: 'readonly',
    setInterval: 'readonly',
    clearInterval: 'readonly',
    setImmediate: 'readonly',
    queueMicrotask: 'readonly',
    URL: 'readonly',
    URLSearchParams: 'readonly',
    TextEncoder: 'readonly',
    TextDecoder: 'readonly',
    AbortController: 'readonly',
    fetch: 'readonly',
    FormData: 'readonly',
    Blob: 'readonly',
    structuredClone: 'readonly'
};

module.exports = [
    {
        ignores: ['node_modules/**', 'public/**', 'uploads/**', 'coverage/**']
    },
    {
        languageOptions: {
            ecmaVersion: 2022,
            sourceType: 'commonjs',
            globals: { ...commonGlobals, describe: 'readonly', it: 'readonly', test: 'readonly', before: 'readonly', after: 'readonly', beforeEach: 'readonly', afterEach: 'readonly' }
        },
        rules: {
            'no-console': 'error',
            'no-unused-vars': ['error', {
                argsIgnorePattern: '^_',
                varsIgnorePattern: '^_',
                caughtErrors: 'none'
            }],
            'no-debugger': 'error'
        }
    },
    {
        // Exceções explícitas: console como default injetável/testável.
        files: ['src/http/cors.js', 'src/apiKeyAuth.js'],
        rules: { 'no-console': 'off' }
    },
    {
        // Testes e scripts podem usar console e utilitários de teste.
        files: ['tests/**/*.js', 'scripts/**/*.js'],
        rules: { 'no-console': 'off' }
    }
];
