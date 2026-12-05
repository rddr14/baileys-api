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
const { shutdownWebhookQueue } = require('./whatsapp/webhooks');

const PORT = process.env.PORT || 3000;

// Garante que o diretório de uploads existe
const UPLOADS_DIR = getUploadsDir();
if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

// Avisos/erros críticos de configuração no boot (P0-3).
logProductionApiKeyStatus();
warnIfCorsUnconfigured();

const app = createApp();

// Iniciando as conexões ativas com WhatsApp
console.log('Procurando sessões ativas no disco...');
const savedSessionIds = whatsapp.getSavedSessionIds();
for (const sessionId of savedSessionIds) {
    console.log(`Auto-conectando sessão: ${sessionId}`);
    whatsapp.connectToWhatsApp(sessionId).catch((err) => {
        console.error(`[${sessionId}] Erro ao auto-conectar sessão:`, err.message);
    });
}

if (savedSessionIds.length === 0) {
    console.log('Nenhuma sessão salva encontrada. Chame a rota /api/:sessionId/start para começar.');
}

// GC de uploads órfãos (nunca em NODE_ENV=test). `setInterval(...).unref()` interno.
let uploadsGcTimer = null;
if (process.env.NODE_ENV !== 'test') {
    uploadsGcTimer = startUploadsGc({ dir: UPLOADS_DIR });
    // P1-3: limpeza periódica dos caches em memória (TTL dos ACKs de entrega).
    startMemoryCacheSweep();
}

const server = app.listen(PORT, () => {
    console.log(`\n========================================`);
    console.log(`API rodando na porta ${PORT}`);
    console.log(`========================================`);
    console.log(`Verificar status : GET  http://localhost:${PORT}/api/status`);
    console.log(`Obter QR Code    : GET  http://localhost:${PORT}/api/qr`);
    console.log(`Enviar Mensagem  : POST http://localhost:${PORT}/api/messages/text`);
    console.log(`========================================\n`);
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
