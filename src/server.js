require('dotenv').config();
const fs = require('fs');
const { createApp } = require('./app');
const whatsapp = require('./whatsapp');
const { logProductionApiKeyStatus } = require('./apiKeyAuth');
const { warnIfCorsUnconfigured } = require('./http/cors');
const { getUploadsDir, startUploadsGc } = require('./utils/uploadCleanup');
const { createGracefulShutdown } = require('./http/shutdown');
const { sessions, startMemoryCacheSweep, stopMemoryCacheSweep } = require('./whatsapp/state');
const lifecycle = require('./whatsapp/lifecycle');
const { shutdownWebhookQueue, replayOutbox } = require('./whatsapp/webhooks');
const { logger } = require('./utils/logger');

const PORT = process.env.PORT || 3000;

// P1-3: auto-conexão limitada no boot (evita pico de CPU/memória e de sockets
// simultâneos). 2-3 sessões por vez com um pequeno intervalo entre lotes.
const BOOT_CONNECT_CONCURRENCY = Math.max(1, Math.min(3, Number(process.env.BOOT_CONNECT_CONCURRENCY) || 2));
const BOOT_CONNECT_STAGGER_MS = Math.max(0, Number(process.env.BOOT_CONNECT_STAGGER_MS) || 750);

// Garante que o diretório de uploads existe
const UPLOADS_DIR = getUploadsDir();
if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

// Avisos/erros críticos de configuração no boot (P0-3).
logProductionApiKeyStatus();
warnIfCorsUnconfigured();

const app = createApp();

// P3-3D: reenfileira webhooks pendentes persistidos no outbox (restart). No-op
// quando WEBHOOK_OUTBOX_ENABLED não está ligado.
try {
    const replayed = replayOutbox();
    if (replayed > 0) logger.info('webhook.outbox_replayed', { count: replayed });
} catch (err) {
    logger.error('webhook.outbox_replay_failed', { error: err.message });
}

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Auto-conecta as sessões salvas respeitando `BOOT_CONNECT_CONCURRENCY`.
 * Falhas de uma sessão não impedem as demais. Aguarda todos os lotes terminarem.
 */
async function autoConnectSavedSessions(sessionIds) {
    let index = 0;
    async function worker() {
        while (index < sessionIds.length) {
            const sessionId = sessionIds[index];
            index += 1;
            logger.info('session.auto_connect', { sessionId });
            try {
                await whatsapp.connectToWhatsApp(sessionId);
            } catch (err) {
                logger.error('session.auto_connect_failed', { sessionId, error: err.message });
            }
            if (BOOT_CONNECT_STAGGER_MS > 0 && index < sessionIds.length) {
                await delay(BOOT_CONNECT_STAGGER_MS);
            }
        }
    }
    const workers = Array.from(
        { length: Math.min(BOOT_CONNECT_CONCURRENCY, sessionIds.length) },
        () => worker()
    );
    await Promise.all(workers);
}

// Iniciando as conexões ativas com WhatsApp (em segundo plano, limitado).
logger.info('boot.scanning_sessions');
const savedSessionIds = whatsapp.getSavedSessionIds();
autoConnectSavedSessions(savedSessionIds).catch((err) => {
    logger.error('session.auto_connect_worker_failed', { error: err.message });
});

if (savedSessionIds.length === 0) {
    logger.info('boot.no_saved_sessions', { hint: '/api/:sessionId/start' });
}

// GC de uploads órfãos (nunca em NODE_ENV=test). `setInterval(...).unref()` interno.
let uploadsGcTimer = null;
if (process.env.NODE_ENV !== 'test') {
    uploadsGcTimer = startUploadsGc({ dir: UPLOADS_DIR });
    // P1-3: limpeza periódica dos caches em memória (TTL dos ACKs de entrega).
    startMemoryCacheSweep();
}

const server = app.listen(PORT, () => {
    logger.info('boot.listening', {
        port: Number(PORT),
        endpoints: {
            status: `/api/status`,
            qr: `/api/qr`,
            sendMessage: `/api/messages/text`
        }
    });
});
server.on('error', (err) => {
    logger.error('boot.listen_failed', { error: err.message, code: err.code || null, port: Number(PORT) });
});

// Shutdown gracioso (P1-1): um ÚNICO controlador idempotente no lifecycle.
// O handler instalado aqui inclui o servidor HTTP e o GC de uploads; os
// listeners SIGINT/SIGTERM do lifecycle disparam esta mesma função.
const gracefulShutdown = createGracefulShutdown({
    sessions,
    getServer: () => server,
    stopTimers: [
        () => { if (uploadsGcTimer) clearInterval(uploadsGcTimer); },
        () => { stopMemoryCacheSweep(); }
    ],
    stopWebhookQueue: shutdownWebhookQueue
});
lifecycle.setShutdownHandler(gracefulShutdown);
