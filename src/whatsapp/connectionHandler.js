const { DisconnectReason } = require('@whiskeysockets/baileys');
const QRCode = require('qrcode');

const {
    RECONNECT_BASE_DELAY_MS,
    RECONNECT_MAX_DELAY_MS,
    RECONNECT_STABLE_MS,
    RECONNECT_MAX_ATTEMPTS,
    sessions
} = require('./state');
const { getOnlineStatus } = require('./persistence');
const { sendWebhook } = require('./webhooks');
const { logger } = require('../utils/logger');

/**
 * Converte um statusCode numérico do DisconnectReason no nome legível do enum.
 */
function getDisconnectReasonName(statusCode) {
    if (statusCode === undefined || statusCode === null) return 'unknown';
    const key = Object.keys(DisconnectReason).find(
        (k) => Number.isNaN(Number(k)) && DisconnectReason[k] === statusCode
    );
    return key || 'unknown';
}

/**
 * Calcula o atraso de reconexão com backoff exponencial (teto 5min) e jitter de ±20%.
 */
function computeReconnectDelayMs(attempt) {
    const base = Math.min(
        RECONNECT_BASE_DELAY_MS * Math.pow(2, Math.max(0, attempt - 1)),
        RECONNECT_MAX_DELAY_MS
    );
    return Math.round(base * (0.8 + Math.random() * 0.4));
}

/**
 * Registra o handler de `connection.update` para o socket de uma sessão.
 */
function createConnectionUpdateHandler(sessionId, sock) {
    return async function onConnectionUpdate(update) {
        const { connection, lastDisconnect, qr } = update;
        const currentSession = sessions[sessionId];
        if (!currentSession || (currentSession.sock && currentSession.sock !== sock)) return;

        if (connection || qr) {
            sendWebhook(sessionId, 'connection.update', update);
        }

        if (qr) {
            currentSession.isConnecting = false;
            currentSession.qrCodeUrl = await QRCode.toDataURL(qr);
            currentSession.connectionStatus = 'qr_ready';
            logger.info('wa.qr_ready', { sessionId });
        }

        if (connection === 'close') {
            currentSession.isConnecting = false;
            if (currentSession.stableTimer) {
                clearTimeout(currentSession.stableTimer);
                currentSession.stableTimer = null;
            }

            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const reasonName = getDisconnectReasonName(statusCode);
            const errorMsg = lastDisconnect?.error?.message || '-';
            currentSession.lastDisconnectCode = statusCode ?? null;
            currentSession.lastDisconnectReason = reasonName;

            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            logger.warn('wa.connection_closed', {
                sessionId,
                statusCode: statusCode ?? null,
                reason: reasonName,
                error: errorMsg,
                reconnect: shouldReconnect,
                attempt: currentSession.reconnectAttempts || 0
            });

            // P1-1: durante o shutdown não agenda reconexão (nem reset automático).
            const { isSessionShuttingDown } = require('./lifecycle');
            if (isSessionShuttingDown()) {
                logger.info('wa.reconnect_suppressed_shutdown', { sessionId });
                currentSession.connectionStatus = 'disconnected';
                return;
            }

            if (shouldReconnect) {
                currentSession.reconnectAttempts = (currentSession.reconnectAttempts || 0) + 1;
                if (currentSession.reconnectAttempts > RECONNECT_MAX_ATTEMPTS) {
                    currentSession.connectionStatus = 'paused';
                    logger.error('wa.reconnect_paused', {
                        sessionId,
                        attempts: RECONNECT_MAX_ATTEMPTS,
                        statusCode: statusCode ?? null,
                        reason: reasonName,
                        hint: `/api/${sessionId}/start`
                    });
                } else if (!currentSession.reconnectTimer) {
                    const delayMs = computeReconnectDelayMs(currentSession.reconnectAttempts);
                    currentSession.connectionStatus = 'reconnecting';
                    logger.info('wa.reconnect_scheduled', {
                        sessionId,
                        attempt: currentSession.reconnectAttempts,
                        maxAttempts: RECONNECT_MAX_ATTEMPTS,
                        delayMs
                    });
                    currentSession.reconnectTimer = setTimeout(() => {
                        if (sessions[sessionId]) {
                            sessions[sessionId].reconnectTimer = null;
                        }
                        const { connectToWhatsApp } = require('./connection');
                        connectToWhatsApp(sessionId, { isReconnect: true }).catch((err) => {
                            logger.error('wa.reconnect_failed', { sessionId, error: err.message });
                        });
                    }, delayMs);
                }
            } else {
                logger.info('wa.logged_out', { sessionId });
                const { resetSession } = require('./lifecycle');
                resetSession(sessionId).catch(err => logger.error('wa.reset_failed', { sessionId, error: err.message }));
            }
        } else if (connection === 'open') {
            currentSession.isConnecting = false;
            logger.info('wa.connected', { sessionId });
            currentSession.connectionStatus = 'connected';
            currentSession.qrCodeUrl = null;
            if (currentSession.stableTimer) {
                clearTimeout(currentSession.stableTimer);
            }
            currentSession.stableTimer = setTimeout(() => {
                if (sessions[sessionId]?.sock === sock && sessions[sessionId]?.connectionStatus === 'connected') {
                    sessions[sessionId].reconnectAttempts = 0;
                    sessions[sessionId].stableTimer = null;
                }
            }, RECONNECT_STABLE_MS);
            if (getOnlineStatus(sessionId)) {
                try {
                    await sock.sendPresenceUpdate('available');
                } catch (error) {
                    logger.error('wa.online_presence_failed', { sessionId, error: error.message });
                }
            }
        }
    };
}

module.exports = {
    getDisconnectReasonName,
    computeReconnectDelayMs,
    createConnectionUpdateHandler
};
