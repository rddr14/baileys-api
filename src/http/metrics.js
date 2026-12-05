'use strict';

/**
 * Coletores de observabilidade (fase P1-3) para `GET /api/metrics`.
 *
 * Todos os dados são lidos de estado JÁ em memória (sem varredura de disco por
 * requisição) e normalizados para números/formas estáveis. Nenhum valor expõe
 * credenciais, secrets, tokens, nomes ou telefones de sessões.
 */

const fs = require('fs');
const { sessions } = require('../whatsapp/state');
const { getSseClientCount } = require('./sseClients');
const { getWebhookMetrics } = require('../whatsapp/webhooks');
const { getUploadsDir } = require('../utils/uploadCleanup');
const { getSseTokenCount } = require('./sseTokens');

const MB = 1024 * 1024;
const KNOWN_STATUSES = ['connected', 'connecting', 'qr_ready', 'reconnecting', 'paused', 'disconnected'];

function roundMb(bytes) {
    const value = Number(bytes) || 0;
    return Math.round((value / MB) * 100) / 100;
}

/** Memória do processo (`process.memoryUsage`), em MB arredondado. */
function collectMemory() {
    let usage = {};
    try { usage = process.memoryUsage(); } catch (_) { usage = {}; }
    return {
        rssMb: roundMb(usage.rss),
        heapUsedMb: roundMb(usage.heapUsed),
        heapTotalMb: roundMb(usage.heapTotal),
        externalMb: roundMb(usage.external)
    };
}

/**
 * Contagem de sessões por estado. `connected`/`connecting`/`disconnected` são os
 * campos exigidos; `detailed` traz os demais estados internos sem identificadores.
 */
function collectSessions() {
    const detailed = {};
    for (const key of KNOWN_STATUSES) detailed[key] = 0;
    let total = 0;
    for (const sess of Object.values(sessions)) {
        if (!sess) continue;
        total += 1;
        const raw = typeof sess.connectionStatus === 'string' ? sess.connectionStatus : 'disconnected';
        // Só estados conhecidos (strings fixas internas) entram no payload.
        const status = KNOWN_STATUSES.includes(raw) ? raw : 'disconnected';
        detailed[status] += 1;
    }
    const disconnected = (detailed.disconnected || 0) + (detailed.paused || 0);
    return {
        total,
        connected: detailed.connected || 0,
        connecting: (detailed.connecting || 0) + (detailed.qr_ready || 0) + (detailed.reconnecting || 0),
        disconnected,
        detailed
    };
}

function collectSse() {
    return {
        activeClients: getSseClientCount(),
        pendingTokens: getSseTokenCount()
    };
}

/** Uploads a partir de `statSync` do diretório (barato; sem `readdir` pesado). */
function collectUploads({ dir = getUploadsDir() } = {}) {
    try {
        const stat = fs.statSync(dir);
        return { configured: true, mtimeMs: stat.mtimeMs };
    } catch (_) {
        return { configured: false, mtimeMs: null };
    }
}

/** Força inteiros em `null` (usa `null` no lugar de `undefined`) para JSON estável. */
function normalizeValue(value) {
    if (value === undefined) return null;
    if (value === null) return null;
    if (Array.isArray(value)) return value.map(normalizeValue);
    if (typeof value === 'object') {
        const out = {};
        for (const [key, item] of Object.entries(value)) out[key] = normalizeValue(item);
        return out;
    }
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') return value;
    return String(value);
}

/**
 * Snapshot de métricas para `GET /api/metrics`. Nunca lança: cada coletor é
 * isolado para que uma falha (ex.: persistência indisponível) não derrube a rota.
 */
function buildMetricsSnapshot({ isShuttingDown = false, uploads } = {}) {
    const safe = (fn, fallback) => {
        try { return fn(); } catch (_) { return fallback; }
    };

    const webhooks = normalizeValue(safe(() => getWebhookMetrics(), {}));

    return {
        status: isShuttingDown ? 'shutting_down' : 'ok',
        uptimeSec: Math.floor(safe(() => process.uptime(), 0)),
        pid: process.pid,
        nodeVersion: process.version,
        memory: safe(collectMemory, { rssMb: 0, heapUsedMb: 0, heapTotalMb: 0, externalMb: 0 }),
        sessions: safe(collectSessions, { total: 0, connected: 0, connecting: 0, disconnected: 0 }),
        sse: safe(collectSse, { activeClients: 0 }),
        webhooks,
        uploads: normalizeValue(uploads !== undefined ? uploads : safe(collectUploads, { configured: false }))
    };
}

module.exports = {
    MB,
    roundMb,
    collectMemory,
    collectSessions,
    collectSse,
    collectUploads,
    normalizeValue,
    buildMetricsSnapshot
};
