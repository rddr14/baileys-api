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
            console.log(`[${sessionId}] QR Code gerado, aguardando scan...`);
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
            console.log(`[${new Date().toISOString()}] [${sessionId}] Conexão fechada. statusCode=${statusCode ?? 'none'} (${reasonName}) msg=${errorMsg} reconectar=${shouldReconnect} tentativas=${currentSession.reconnectAttempts}`);

            // P1-1: durante o shutdown não agenda reconexão (nem reset automático).
            const { isSessionShuttingDown } = require('./lifecycle');
            if (isSessionShuttingDown()) {
                console.log(`[${sessionId}] Shutdown em andamento: reconexão suprimida.`);
                currentSession.connectionStatus = 'disconnected';
                return;
            }

            if (shouldReconnect) {
                currentSession.reconnectAttempts = (currentSession.reconnectAttempts || 0) + 1;
                if (currentSession.reconnectAttempts > RECONNECT_MAX_ATTEMPTS) {
                    currentSession.connectionStatus = 'paused';
                    console.error(`[${new Date().toISOString()}] [${sessionId}] Reconexão pausada após ${RECONNECT_MAX_ATTEMPTS} tentativas consecutivas sem estabilidade (último motivo: ${statusCode ?? 'none'} ${reasonName}). Chame /api/${sessionId}/start para retomar.`);
                } else if (!currentSession.reconnectTimer) {
                    const delayMs = computeReconnectDelayMs(currentSession.reconnectAttempts);
                    currentSession.connectionStatus = 'reconnecting';
                    console.log(`[${new Date().toISOString()}] [${sessionId}] Agendando reconexão #${currentSession.reconnectAttempts}/${RECONNECT_MAX_ATTEMPTS} em ${delayMs}ms...`);
                    currentSession.reconnectTimer = setTimeout(() => {
                        if (sessions[sessionId]) {
                            sessions[sessionId].reconnectTimer = null;
                        }
                        const { connectToWhatsApp } = require('./connection');
                        connectToWhatsApp(sessionId, { isReconnect: true }).catch((err) => {
                            console.error(`[${sessionId}] Falha na reconexão automática:`, err.message);
                        });
                    }, delayMs);
                }
            } else {
                console.log(`[${sessionId}] Dispositivo deslogado pelo WhatsApp. Limpando credenciais...`);
                const { resetSession } = require('./lifecycle');
                resetSession(sessionId).catch(err => console.error('Erro ao limpar sessão:', err));
            }
        } else if (connection === 'open') {
            currentSession.isConnecting = false;
            console.log(`[${sessionId}] Conexão estabelecida com sucesso!`);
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
                    console.error(`[${sessionId}] Falha ao aplicar status online configurado:`, error.message);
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
