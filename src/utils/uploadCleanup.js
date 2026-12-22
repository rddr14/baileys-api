'use strict';

/**
 * Limpeza de uploads e GC de arquivos órfãos (fase P0-2).
 *
 * - `safeUnlink(filePath)`: remove um arquivo temporário do multer ignorando ENOENT.
 * - `getUploadsDir()`: diretório de uploads (`UPLOADS_DIR`, padrão `<repo>/uploads`).
 * - `cleanupOrphanUploads({ dir, ttlMs, now })`: remove arquivos do diretório mais
 *   antigos que `UPLOAD_ORPHAN_TTL_MS` (padrão 1h). Sem dependências internas.
 */

const fs = require('fs');
const path = require('path');
const { logger } = require('./logger');

const DEFAULT_ORPHAN_TTL_MS = 60 * 60 * 1000; // 1 hora

function getUploadsDir() {
    if (process.env.UPLOADS_DIR && String(process.env.UPLOADS_DIR).trim()) {
        return path.resolve(String(process.env.UPLOADS_DIR).trim());
    }
    return path.join(__dirname, '..', '..', 'uploads');
}

function getOrphanTtlMs() {
    const raw = process.env.UPLOAD_ORPHAN_TTL_MS;
    const parsed = Number(String(raw ?? '').trim());
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_ORPHAN_TTL_MS;
}

/**
 * Remove `filePath` silenciosamente. Arquivos inexistentes (ENOENT) são ignorados.
 * @returns {boolean} true se removeu, false se não existia ou falhou.
 */
function safeUnlink(filePath) {
    if (!filePath || typeof filePath !== 'string') return false;
    try {
        fs.unlinkSync(filePath);
        return true;
    } catch (err) {
        if (err && err.code !== 'ENOENT') {
            logger.warn('uploads.unlink_failed', { filePath, error: err.message });
        }
        return false;
    }
}

/**
 * Remove arquivos regulares do diretório cujo mtime é mais antigo que o TTL.
 * Nunca segue para fora de `dir` (não recursivo) e ignora subdiretórios.
 * @returns {{ scanned: number, removed: string[] }}
 */
function cleanupOrphanUploads({ dir = getUploadsDir(), ttlMs = getOrphanTtlMs(), now = Date.now() } = {}) {
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
        return { scanned: 0, removed: [] };
    }

    const removed = [];
    let scanned = 0;
    for (const entry of entries) {
        if (!entry.isFile() || entry.name.startsWith('.')) continue;
        scanned += 1;
        const fullPath = path.join(dir, entry.name);
        try {
            const stat = fs.statSync(fullPath);
            if (now - stat.mtimeMs > ttlMs) {
                fs.unlinkSync(fullPath);
                removed.push(fullPath);
            }
        } catch (_) {
            // arquivo removido concorrentemente ou inacessível: ignora
        }
    }
    return { scanned, removed };
}

/** Executa o GC em background sem travar o encerramento (intervalo `unref`). */
function startUploadsGc({ dir = getUploadsDir(), intervalMs = 15 * 60 * 1000 } = {}) {
    const run = () => {
        try {
            const { removed } = cleanupOrphanUploads({ dir });
            if (removed.length) logger.info('uploads.gc_removed', { count: removed.length });
        } catch (err) {
            logger.warn('uploads.gc_failed', { error: err.message });
        }
    };
    run();
    const timer = setInterval(run, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    return timer;
}

module.exports = {
    DEFAULT_ORPHAN_TTL_MS,
    getUploadsDir,
    getOrphanTtlMs,
    safeUnlink,
    cleanupOrphanUploads,
    startUploadsGc
};
