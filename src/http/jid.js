'use strict';

const { cachedOnWhatsApp } = require('../utils/onWhatsAppCache');

/**
 * Formata um número em JID. Retorna `${clean}@g.us` para grupos e
 * `${clean}@s.whatsapp.net` para os demais. Retorna null se vazio.
 */
function formatJid(number) {
    if (number === null || number === undefined) return null;
    const str = String(number);
    const clean = str.replace(/@.*/g, '').replace(/[^0-9]/g, '');
    if (!clean) return null;
    if (str.includes('@g.us')) return `${clean}@g.us`;
    return `${clean}@s.whatsapp.net`;
}

/**
 * Valida e resolve o JID correto de um número via onWhatsApp().
 *
 * - strict = true (routes.js): lança erro se o número não existir no WhatsApp.
 * - strict = false (evolutionRoutes.js): retorna `${clean}@s.whatsapp.net` como
 *   fallback em qualquer falha.
 *
 * Números já com sufixo de grupo/broadcast/newsletter/lid são retornados como estão.
 */
async function resolveJid(sock, number, { strict = true } = {}) {
    if (!strict) {
        if (number === null || number === undefined || number === '') return null;
        const str = String(number);
        if (str.includes('@g.us') || str.includes('@broadcast') || str.includes('@newsletter') || str.includes('@lid')) {
            return str;
        }
        const clean = str.replace(/@.*/g, '').replace(/[^0-9]/g, '');
        try {
            const [result] = await cachedOnWhatsApp(sock, clean);
            if (result && result.exists && result.jid) {
                return result.jid;
            }
        } catch (_) { }
        return `${clean}@s.whatsapp.net`;
    }

    if (typeof number === 'string' && (number.includes('@g.us') || number.includes('@broadcast') || number.includes('@newsletter') || number.includes('@lid'))) {
        return number;
    }
    const cleanNumber = String(number ?? '').replace(/@.*/g, '').replace(/[^0-9]/g, '');
    if (!cleanNumber) {
        throw new Error('Número inválido: informe apenas dígitos ou um JID válido.');
    }

    const [result] = await cachedOnWhatsApp(sock, cleanNumber);

    if (!result || !result.exists) {
        throw new Error(`Número ${cleanNumber} não encontrado no WhatsApp.`);
    }

    return result.jid;
}

/**
 * Compara dois números de telefone normalizando para dígitos e permitindo
 * correspondência exata, por inclusão ou pelos últimos 8 dígitos.
 */
function matchPhone(contactNum, searchNum) {
    if (contactNum === null || contactNum === undefined || searchNum === null || searchNum === undefined) return false;
    const cClean = String(contactNum).replace(/[^0-9]/g, '');
    const sClean = String(searchNum).replace(/[^0-9]/g, '');
    if (!cClean || !sClean) return false;
    if (cClean === sClean) return true;
    if (cClean.includes(sClean)) return true;
    if (cClean.length >= 8 && sClean.length >= 8) {
        return cClean.slice(-8) === sClean.slice(-8);
    }
    return false;
}

module.exports = {
    formatJid,
    resolveJid,
    matchPhone
};
