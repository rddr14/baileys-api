require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const routes = require('./routes');
const evolutionRoutes = require('./evolutionRoutes');
const whatsapp = require('./whatsapp');
const { apiKeyAuth, getApiKeys } = require('./apiKeyAuth');
const { registerValueRoutes } = require('./routes/valueRoutes');
const { registerEvolutionValueRoutes } = require('./evolution/valueRoutes');
const { uploadErrorHandler } = require('./http/uploads');
const { getUploadsDir, startUploadsGc } = require('./utils/uploadCleanup');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;

// Limite de corpo (JSON/form). Padrão 25mb: cobre base64 da Evolution API com teto seguro.
const JSON_BODY_LIMIT = process.env.JSON_BODY_LIMIT || '25mb';

// Garante que o diretório de uploads existe
const UPLOADS_DIR = getUploadsDir();
if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

// Middlewares
app.use(cors());
app.use(express.json({ limit: JSON_BODY_LIMIT }));
app.use(express.urlencoded({ extended: true, limit: JSON_BODY_LIMIT, parameterLimit: 10000 }));
// Erros do multer (LIMIT_FILE_SIZE → 413 JSON); demais erros seguem o fluxo padrão.
app.use(uploadErrorHandler);

// Roteamento
app.use(express.static(path.join(__dirname, '../public')));

// Health check sempre aberto (não exige API key)
app.get('/health', (req, res) => {
    res.json({ success: true, status: 'ok', apiKeyRequired: getApiKeys().length > 0 });
});

// Rota amigável para a Documentação RESTful
app.get('/docs', (req, res) => {
    res.sendFile(path.join(__dirname, '../public/docs.html'));
});

// Autenticação por API key (só aplica se houver chave cadastrada).
// /health e /docs são declarados antes deste middleware, portanto ficam abertos.
const requireApiKey = apiKeyAuth();

// Rotas com `:sessionId`/`:instance` na raiz (fora do prefixo /api) registradas
// com a mesma validação de identificador dos routers (respostas 400 idênticas).
registerValueRoutes(app);
registerEvolutionValueRoutes(app);

app.use('/api', requireApiKey, routes);

// Camada de compatibilidade 100% com Evolution API v2 (atende rotas como /group/fetchAllGroups/..., /message/sendText/..., etc)
app.use(requireApiKey, evolutionRoutes);
app.use('/api', evolutionRoutes);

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
if (process.env.NODE_ENV !== 'test') {
    startUploadsGc({ dir: UPLOADS_DIR });
}

app.listen(PORT, () => {
    console.log(`\n========================================`);
    console.log(`API rodando na porta ${PORT}`);
    console.log(`========================================`);
    console.log(`Verificar status : GET  http://localhost:${PORT}/api/status`);
    console.log(`Obter QR Code    : GET  http://localhost:${PORT}/api/qr`);
    console.log(`Enviar Mensagem  : POST http://localhost:${PORT}/api/messages/text`);
    console.log(`========================================\n`);
});
