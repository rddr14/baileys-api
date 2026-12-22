const express = require('express');
const router = express.Router();

const sse = require('./routes/sse');
const health = require('./routes/health');
const directory = require('./routes/directory');
const sessions = require('./routes/sessions');
const chats = require('./routes/chats');
const messages = require('./routes/messages');
const messagesExtras = require('./routes/messagesExtras');
const presenceRouter = require('./routes/presence');
const messagesButtons = require('./routes/messagesButtons');
const groups = require('./routes/groups');
const labels = require('./routes/labels');
const catalog = require('./routes/catalog');
const statuses = require('./routes/statuses');
const { createUrlGuardSessionId } = require('./http/sessionUrlGuard');
const { isShuttingDown } = require('./whatsapp/lifecycle');

// Ordem de montagem preserva exatamente a ordem histórica das rotas registradas.
// Guard de identificador (P0-1) roda antes de qualquer roteamento dos sub-routers.
router.use(createUrlGuardSessionId({ entityLabel: 'Sessão' }));
// Observabilidade autenticada (P1-3): `/api/metrics` sob o gate único de API key.
router.use(health.createHealthRouter({ isShuttingDown: () => isShuttingDown }));
router.use(sse);
router.use(directory);
router.use(sessions.router);
router.use(chats.router);
router.use(messages.textMediaRouter);
router.use(sessions.buttonSettingsRouter);
router.use(messagesButtons);
router.use(presenceRouter);
router.use(messages.restRouter);
router.use(messagesExtras);
router.use(chats.listRouter);
router.use(groups);
router.use(labels);
router.use(catalog);
router.use(statuses);

module.exports = router;
