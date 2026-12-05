'use strict';

/**
 * Limites numéricos de borda (fase P2-1).
 *
 * Teto seguro para atrasos/presença (anti-abuso de filas de envio) e limite de
 * lote do `/directory/sync-crm`. Todos configuráveis por env, lidos a cada
 * chamada para refletir `.env`/testes. Base sem dependências internas.
 */

const values = require('./validationValues');

const DEFAULTS = Object.freeze({
    TYPING_DELAY_MIN_MS: 0,
    TYPING_DELAY_MAX_MS: 15000,
    PRESENCE_DURATION_MIN_MS: 0,
    PRESENCE_DURATION_MAX_MS: 15000,
    DIRECTORY_SYNC_MAX_ITEMS: 5000,
    GROUP_PARTICIPANTS_MAX_ITEMS: 1000
});

const ENV_KEYS = Object.freeze({
    TYPING_DELAY_MIN_MS: 'TYPING_DELAY_MIN_MS',
    TYPING_DELAY_MAX_MS: 'TYPING_DELAY_MAX_MS',
    PRESENCE_DURATION_MIN_MS: 'PRESENCE_DURATION_MIN_MS',
    PRESENCE_DURATION_MAX_MS: 'PRESENCE_DURATION_MAX_MS',
    DIRECTORY_SYNC_MAX_ITEMS: 'DIRECTORY_SYNC_MAX_ITEMS',
    GROUP_PARTICIPANTS_MAX_ITEMS: 'GROUP_PARTICIPANTS_MAX_ITEMS'
});

function readEnvInt(key, fallback, { min = 0 } = {}) {
    const parsed = values.toInteger(process.env[key]);
    if (parsed === null || parsed < min) return fallback;
    return parsed;
}

/**
 * Limites de um campo de atraso (`typingDelay`/`delay`/`duration`).
 * Garante `min <= max` mesmo com env incoerente.
 */
function delayLimits(kind) {
    const isPresence = kind === 'presence';
    const minKey = isPresence ? 'PRESENCE_DURATION_MIN_MS' : 'TYPING_DELAY_MIN_MS';
    const maxKey = isPresence ? 'PRESENCE_DURATION_MAX_MS' : 'TYPING_DELAY_MAX_MS';
    const min = readEnvInt(ENV_KEYS[minKey], DEFAULTS[minKey]);
    const max = readEnvInt(ENV_KEYS[maxKey], DEFAULTS[maxKey], { min: 1 });
    return {
        min,
        max: Math.max(min, max)
    };
}

function directorySyncMaxItems() {
    return readEnvInt(ENV_KEYS.DIRECTORY_SYNC_MAX_ITEMS, DEFAULTS.DIRECTORY_SYNC_MAX_ITEMS, { min: 1 });
}

function groupParticipantsMaxItems() {
    return readEnvInt(ENV_KEYS.GROUP_PARTICIPANTS_MAX_ITEMS, DEFAULTS.GROUP_PARTICIPANTS_MAX_ITEMS, { min: 1 });
}

module.exports = {
    DEFAULTS,
    ENV_KEYS,
    delayLimits,
    directorySyncMaxItems,
    groupParticipantsMaxItems
};
