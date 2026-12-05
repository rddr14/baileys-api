'use strict';

const express = require('express');
const { buildMetricsSnapshot } = require('../http/metrics');

/**
 * Rotas de observabilidade (fase P1-3).
 *
 * `createHealthRouter({ isShuttingDown })` é montado em `src/routes.js` sob
 * `/api`, portanto já protegido pelo gate único `apiKeyAuth` de
 * `src/http/mounts.js`. NUNCA expor `/api/metrics` sem API key — não registrar
 * entrada em `SSE_SELF_AUTH_PATHS`.
 *
 *   GET /api/metrics → snapshot enxuto e seguro (ver `buildMetricsSnapshot`).
 *
 * `isShuttingDown` é uma função getter (retorna boolean) injetada pelo chamador
 * para refletir o estado atual sem criar ciclo (`routes` -> `whatsapp`).
 */

function createHealthRouter(options = {}) {
    const router = express.Router();
    const isShuttingDown = typeof options.isShuttingDown === 'function'
        ? options.isShuttingDown
        : () => false;

    router.get('/metrics', (req, res) => {
        const snapshot = buildMetricsSnapshot({ isShuttingDown: Boolean(isShuttingDown()) });
        return res.status(200).json(snapshot);
    });

    return router;
}

/**
 * Liveness público leve (montado em `/health` por `src/app.js`).
 * Compatibilidade preservada: `{ success, status, apiKeyRequired }` + extras
 * aditivos `uptimeSec`/`timestamp`. `status: "shutting_down"` durante o desligamento.
 * O HTTP 503/200 é decidido pelo chamador (ver `src/app.js`).
 */
function buildLivenessBody({ isShuttingDown = false, apiKeyRequired = false, now = Date.now(), uptimeSec } = {}) {
    const shutting = Boolean(isShuttingDown);
    const uptime = Number.isFinite(uptimeSec) ? Math.floor(uptimeSec) : Math.floor(process.uptime());
    return {
        success: !shutting,
        status: shutting ? 'shutting_down' : 'ok',
        apiKeyRequired: Boolean(apiKeyRequired),
        uptimeSec: Math.max(0, uptime),
        timestamp: new Date(now).toISOString()
    };
}

module.exports = {
    createHealthRouter,
    buildLivenessBody
};
