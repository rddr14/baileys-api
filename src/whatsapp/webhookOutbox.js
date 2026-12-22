'use strict';

/**
 * Outbox persistente de webhooks (P3-3D).
 *
 * Objetivo: sobreviver a restart. Quando `WEBHOOK_OUTBOX_ENABLED=true`, os
 * eventos de webhook são gravados em SQLite (WAL) ANTES do envio, e só são
 * removidos após entrega confirmada. Eventos esgotados (falha permanente ou
 * retries esgotados) vão para uma DLQ (`webhook_outbox_dlq`) em vez de serem
 * perdidos silenciosamente.
 *
 * Isolamento / dependências:
 * - Só depende de builtins e de `better-sqlite3` recebido pelo chamador
 *   (default `require('better-sqlite3')`, injetável nos testes).
 * - Pragmas via `utils/sqlite` (WAL + synchronous NORMAL + busy_timeout).
 * - Sem imports de domínio (não importa `webhooks`/`persistence`), evitando ciclos.
 *
 * O módulo é PURO quanto a envio: não despacha nada por si só. Quem enfileira
 * (`webhooks.js`) decide quando `markDelivered`/`markFailed`/`moveToDlq`.
 *
 * Variáveis de ambiente:
 * - `WEBHOOK_OUTBOX_ENABLED` (false) liga a persistência.
 * - `WEBHOOK_OUTBOX_DB` (webhook_outbox.db na raiz) caminho do SQLite.
 * - `WEBHOOK_OUTBOX_MAX_ATTEMPTS` (5) tentativas antes de mover para DLQ.
 */

const path = require('path');
const { applyStandardPragmas, checkpointAndClose } = require('../utils/sqlite');
const { getDataDir } = require('../utils/dataDir');

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_DB_NAME = 'webhook_outbox.db';

function isOutboxEnabled() {
    const raw = process.env.WEBHOOK_OUTBOX_ENABLED;
    return raw === 'true' || raw === '1';
}

function readEnvConfig() {
    const rawMax = Number(process.env.WEBHOOK_OUTBOX_MAX_ATTEMPTS);
    const maxAttempts = Number.isFinite(rawMax) && rawMax > 0
        ? Math.floor(rawMax)
        : DEFAULT_MAX_ATTEMPTS;
    const dbPath = process.env.WEBHOOK_OUTBOX_DB
        || path.join(getDataDir(), DEFAULT_DB_NAME);
    return { dbPath, maxAttempts };
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS webhook_outbox (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    event TEXT NOT NULL,
    url TEXT NOT NULL,
    payload TEXT NOT NULL,
    headers TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_webhook_outbox_created ON webhook_outbox (created_at);

CREATE TABLE IF NOT EXISTS webhook_outbox_dlq (
    id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    event TEXT NOT NULL,
    url TEXT NOT NULL,
    payload TEXT NOT NULL,
    headers TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_error TEXT,
    reason TEXT,
    moved_at INTEGER NOT NULL,
    PRIMARY KEY (id, moved_at)
);
CREATE INDEX IF NOT EXISTS idx_webhook_outbox_dlq_session ON webhook_outbox_dlq (session_id);
`;

function safeParseHeaders(raw) {
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
        return {};
    }
}

function serializeId(seq) {
    return `${Date.now().toString(36)}-${seq.toString(36)}`;
}

/**
 * @param {object} [options]
 * @param {string} [options.dbPath] caminho do SQLite (default via env).
 * @param {Function} [options.Database] construtor better-sqlite3 (injeta `:memory:` em testes).
 * @param {number} [options.maxAttempts] tentativas antes da DLQ.
 * @param {number} [options.now] relógio injetável.
 * @param {object} [options.logger] logger opcional (`warn`/`error`).
 * @param {boolean} [options.enabled] força o estado (default: env).
 */
function createWebhookOutbox(options = {}) {
    const env = readEnvConfig();
    const Database = options.Database || require('better-sqlite3');
    const dbPath = options.dbPath || env.dbPath;
    const maxAttempts = Number.isFinite(options.maxAttempts) && options.maxAttempts > 0
        ? Math.floor(options.maxAttempts)
        : env.maxAttempts;
    const now = typeof options.now === 'function' ? options.now : Date.now;
    const logger = options.logger || null;
    const enabled = options.enabled === undefined ? isOutboxEnabled() : Boolean(options.enabled);

    let db = null;
    let seq = 0;
    const stmts = {};

    function log(level, msg, meta) {
        try {
            if (logger && typeof logger[level] === 'function') logger[level](msg, meta);
        } catch (_) {}
    }

    function open() {
        if (!enabled || db) return db;
        db = new Database(dbPath);
        applyStandardPragmas(db);
        try { db.pragma('temp_store = MEMORY'); } catch (_) {}
        db.exec(SCHEMA);
        stmts.insert = db.prepare(`
            INSERT INTO webhook_outbox
                (id, session_id, event, url, payload, headers, attempts, created_at, updated_at, last_error)
            VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, NULL)
        `);
        stmts.get = db.prepare('SELECT * FROM webhook_outbox WHERE id = ?');
        stmts.pending = db.prepare('SELECT * FROM webhook_outbox ORDER BY created_at ASC, id ASC');
        stmts.count = db.prepare('SELECT COUNT(*) AS cnt FROM webhook_outbox');
        stmts.bump = db.prepare(`
            UPDATE webhook_outbox SET attempts = attempts + 1, updated_at = ?, last_error = ? WHERE id = ?
        `);
        stmts.remove = db.prepare('DELETE FROM webhook_outbox WHERE id = ?');
        stmts.insertDlq = db.prepare(`
            INSERT INTO webhook_outbox_dlq
                (id, session_id, event, url, payload, headers, attempts, created_at, updated_at, last_error, reason, moved_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        stmts.dlq = db.prepare('SELECT * FROM webhook_outbox_dlq ORDER BY moved_at ASC');
        stmts.dlqCount = db.prepare('SELECT COUNT(*) AS cnt FROM webhook_outbox_dlq');
        stmts.removeSession = db.prepare('DELETE FROM webhook_outbox WHERE session_id = ?');
        stmts.removeSessionDlq = db.prepare('DELETE FROM webhook_outbox_dlq WHERE session_id = ?');
        return db;
    }

    /**
     * Persiste um evento antes do envio. Retorna o `id` (string) ou `null` se o
     * outbox estiver desabilitado/inválido. Nunca lança.
     */
    function record({ sessionId, event, url, payload, headers }) {
        if (!enabled) return null;
        try {
            open();
            seq += 1;
            const id = serializeId(seq);
            const at = now();
            stmts.insert.run(
                id,
                String(sessionId),
                String(event),
                String(url),
                String(payload),
                JSON.stringify(headers || {}),
                at,
                at
            );
            return id;
        } catch (err) {
            log('error', '[outbox] falha ao persistir webhook', { error: err.message });
            return null;
        }
    }

    /** Marca tentativa falha; incrementa `attempts`. Retorna o novo total (ou null). */
    function markAttempt(id, error) {
        if (!enabled || !id) return null;
        try {
            open();
            const message = error ? String(error.message || error).slice(0, 200) : null;
            stmts.bump.run(now(), message, id);
            const row = stmts.get.get(id);
            return row ? row.attempts : null;
        } catch (err) {
            log('error', '[outbox] falha ao atualizar tentativa', { error: err.message });
            return null;
        }
    }

    /** Remove o evento após entrega confirmada. Retorna true se removido. */
    function markDelivered(id) {
        if (!enabled || !id) return false;
        try {
            open();
            const info = stmts.remove.run(id);
            return info.changes > 0;
        } catch (err) {
            log('error', '[outbox] falha ao remover entregue', { error: err.message });
            return false;
        }
    }

    /**
     * Move o evento para a DLQ (removendo da outbox). Usado quando esgotam as
     * tentativas ou há falha permanente. Retorna true se movido.
     */
    function moveToDlq(id, reason) {
        if (!enabled || !id) return false;
        try {
            open();
            const row = stmts.get.get(id);
            if (!row) return false;
            const at = now();
            const tx = db.transaction(() => {
                stmts.insertDlq.run(
                    row.id, row.session_id, row.event, row.url, row.payload, row.headers,
                    row.attempts, row.created_at, at, row.last_error,
                    reason ? String(reason).slice(0, 200) : null, at
                );
                stmts.remove.run(id);
            });
            tx();
            return true;
        } catch (err) {
            log('error', '[outbox] falha ao mover para DLQ', { error: err.message });
            return false;
        }
    }

    /** Retorna os eventos pendentes (ordem de criação) em formato de item de fila. */
    function loadPending() {
        if (!enabled) return [];
        try {
            open();
            return stmts.pending.all().map((row) => ({
                outboxId: row.id,
                sessionId: row.session_id,
                event: row.event,
                url: row.url,
                payload: row.payload,
                headers: safeParseHeaders(row.headers),
                attempts: row.attempts,
                createdAt: row.created_at
            }));
        } catch (err) {
            log('error', '[outbox] falha ao carregar pendentes', { error: err.message });
            return [];
        }
    }

    function pendingCount() {
        if (!enabled) return 0;
        try { open(); return stmts.count.get().cnt; } catch (_) { return 0; }
    }

    function dlqCount() {
        if (!enabled) return 0;
        try { open(); return stmts.dlqCount.get().cnt; } catch (_) { return 0; }
    }

    function listDlq() {
        if (!enabled) return [];
        try {
            open();
            return stmts.dlq.all().map((row) => ({
                id: row.id,
                sessionId: row.session_id,
                event: row.event,
                url: row.url,
                attempts: row.attempts,
                lastError: row.last_error,
                reason: row.reason,
                movedAt: row.moved_at
            }));
        } catch (_) {
            return [];
        }
    }

    /** Remove eventos (outbox + DLQ) de uma sessão excluída (evita leak). */
    function forgetSession(sessionId) {
        if (!enabled) return 0;
        try {
            open();
            const a = stmts.removeSession.run(String(sessionId)).changes;
            const b = stmts.removeSessionDlq.run(String(sessionId)).changes;
            return a + b;
        } catch (_) {
            return 0;
        }
    }

    /** Checkpoint + close gracioso (idempotente). `utils/sqlite` trata banco fechado. */
    function close() {
        if (!db) return false;
        const closed = checkpointAndClose(db);
        db = null;
        return closed;
    }

    return {
        enabled,
        maxAttempts,
        record,
        markAttempt,
        markDelivered,
        moveToDlq,
        loadPending,
        pendingCount,
        dlqCount,
        listDlq,
        forgetSession,
        close,
        get dbPath() { return dbPath; },
        get db() { return db; }
    };
}

module.exports = {
    DEFAULT_MAX_ATTEMPTS,
    DEFAULT_DB_NAME,
    SCHEMA,
    isOutboxEnabled,
    readEnvConfig,
    createWebhookOutbox
};
