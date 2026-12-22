'use strict';

const fs = require('fs');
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

/**
 * Readiness público (montado em `/ready` por `src/app.js`, P3-2C).
 *
 * Verifica prontidão operacional para receber tráfego:
 *   1. não está em desligamento;
 *   2. `UPLOADS_DIR` existe e é acessível para leitura/escrita (`R_OK|W_OK`);
 *   3. os SQLites respondem (`SELECT 1`) — por padrão o `globalDirectory`.
 *
 * Dependências injetáveis facilitam testes e evitam ciclo (`app` -> `whatsapp`).
 * Nunca lança: falhas viram `checks.*.ok = false` e HTTP 503 pelo chamador.
 *
 * Corpo: `{ success, status, checks: { shutdown, uploads, sqlite }, timestamp }`.
 * `status` = `"ready"` | `"not_ready"`; nunca expõe caminhos, chunks ou secrets.
 */
function buildReadinessBody(options = {}) {
    const {
        isShuttingDown = false,
        uploadsDir,
        checkUploads,
        checkSqlite,
        now = Date.now()
    } = options;

    const shutting = Boolean(isShuttingDown);
    const checks = {
        shutdown: { ok: !shutting },
        uploads: { ok: false },
        sqlite: { ok: false }
    };

    if (!shutting) {
        try {
            const accessed = typeof checkUploads === 'function'
                ? Boolean(checkUploads(uploadsDir))
                : (() => {
                    if (!uploadsDir) return false;
                    fs.accessSync(uploadsDir, fs.constants.R_OK | fs.constants.W_OK);
                    return true;
                })();
            checks.uploads.ok = accessed;
        } catch (_) {
            checks.uploads.ok = false;
        }

        try {
            checks.sqlite.ok = typeof checkSqlite === 'function' ? Boolean(checkSqlite()) : false;
        } catch (_) {
            checks.sqlite.ok = false;
        }
    }

    const ready = !shutting && checks.uploads.ok && checks.sqlite.ok;
    return {
        success: ready,
        status: ready ? 'ready' : 'not_ready',
        checks,
        timestamp: new Date(now).toISOString()
    };
}

module.exports = {
    createHealthRouter,
    buildLivenessBody,
    buildReadinessBody
};
