const express = require('express');
const router = express.Router();

const instances = require('./evolution/instances');
const webhooks = require('./evolution/webhooks');
const messages = require('./evolution/messages');
const chats = require('./evolution/chats');
const groups = require('./evolution/groups');
const labels = require('./evolution/labels');
const statuses = require('./evolution/statuses');

// Ordem de montagem preserva exatamente a ordem histórica das rotas registradas.
router.use(instances);
router.use(webhooks);
router.use(messages.router);
router.use(chats);
router.use(groups);
router.use(labels);
router.use(messages.buttonsRouter);
router.use(statuses);

module.exports = router;
