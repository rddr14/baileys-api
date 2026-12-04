const { jidNormalizedUser } = require('@whiskeysockets/baileys');

const { getSocket } = require('./connection');
const { normalizeStatusTargetJid } = require('./statusOperations');

async function updateProfileStatus(sessionId, status) {
    if (status === undefined || status === null) {
        throw new Error('O parâmetro "status" é obrigatório.');
    }
    const sock = getSocket(sessionId);
    const text = String(status);
    await sock.updateProfileStatus(text);
    return {
        success: true,
        status: text
    };
}

async function fetchProfileStatus(sessionId, phoneOrNumbers) {
    const sock = getSocket(sessionId);
    const meJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;

    const list = Array.isArray(phoneOrNumbers)
        ? phoneOrNumbers
        : (phoneOrNumbers ? [phoneOrNumbers] : (meJid ? [meJid] : []));

    const jids = list
        .map((item) => normalizeStatusTargetJid(String(item || '')))
        .filter(Boolean);

    if (jids.length === 0) {
        throw new Error('Informe um número válido ou conecte a sessão.');
    }

    const raw = await sock.fetchStatus(...jids);
    const items = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    const first = items[0] || {};
    const statusVal = typeof first?.status === 'object'
        ? (first.status?.status ?? null)
        : (first?.status ?? null);
    const setAtVal = typeof first?.status === 'object'
        ? (first.status?.setAt ?? first?.setAt ?? null)
        : (first?.setAt ?? null);

    return {
        success: true,
        jid: first?.id || jids[0],
        status: statusVal,
        setAt: setAtVal,
        items,
        raw
    };
}

async function getStatusPrivacy(sessionId) {
    const sock = getSocket(sessionId);
    const settings = await sock.fetchPrivacySettings(true);
    return {
        success: true,
        statusPrivacy: settings?.status || null,
        privacySettings: settings
    };
}

async function updateStatusPrivacy(sessionId, value) {
    const valid = ['all', 'contacts', 'contact_blacklist', 'none'];
    const cleanValue = String(value || '').trim();
    if (!valid.includes(cleanValue)) {
        throw new Error(`Valor inválido para privacidade de status. Use um de: ${valid.join(', ')}`);
    }
    const sock = getSocket(sessionId);
    await sock.updateStatusPrivacy(cleanValue);
    return {
        success: true,
        statusPrivacy: cleanValue
    };
}

module.exports = {
    updateProfileStatus,
    fetchProfileStatus,
    getStatusPrivacy,
    updateStatusPrivacy
};
