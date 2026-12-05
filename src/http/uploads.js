'use strict';

/**
 * Upload de arquivos (fase P0-2): multer com diretório/limite explícitos e
 * tratamento de erro (413 JSON para `LIMIT_FILE_SIZE`).
 *
 * Ordem correta nas rotas: `validateSessionParam, requireConnection, uploadSingle('file')`
 * — nenhum arquivo é gravado em disco quando a sessão não existe/está desconectada.
 * `uploadSingle` também remove o temporário em `res.on('finish'/'close')`, como
 * rede de segurança para respostas de erro de middlewares posteriores.
 */

const multer = require('multer');
const { getUploadsDir, safeUnlink } = require('../utils/uploadCleanup');

const DEFAULT_UPLOAD_MAX_BYTES = 52428800; // 50 MB

function getUploadMaxBytes() {
    const raw = process.env.UPLOAD_MAX_BYTES;
    const parsed = Number(String(raw ?? '').trim());
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_UPLOAD_MAX_BYTES;
}

const upload = multer({
    dest: getUploadsDir(),
    limits: { fileSize: getUploadMaxBytes(), files: 1, fields: 100, fieldSize: 1024 * 1024 }
});

/** Wrapper de `upload.single` com cleanup de segurança ao finalizar a resposta. */
function uploadSingle(fieldName = 'file') {
    const handler = upload.single(fieldName);
    return function uploadSingleWithCleanup(req, res, next) {
        let cleaned = false;
        const cleanup = () => {
            if (cleaned) return;
            cleaned = true;
            safeUnlink(req.file?.path);
        };
        res.on('finish', cleanup);
        res.on('close', cleanup);
        handler(req, res, (err) => (err ? next(err) : next()));
    };
}

/** Remove arquivos temporários da requisição (`req.file` e `req.files`). */
function cleanupRequestUploads(req) {
    if (!req) return;
    safeUnlink(req.file?.path);
    const files = req.files;
    if (Array.isArray(files)) {
        for (const file of files) safeUnlink(file?.path);
    } else if (files && typeof files === 'object') {
        for (const list of Object.values(files)) {
            if (Array.isArray(list)) for (const file of list) safeUnlink(file?.path);
        }
    }
}

/** Erros do multer → JSON (`LIMIT_FILE_SIZE` = HTTP 413). */
function uploadErrorHandler(err, req, res, next) {
    if (!err || typeof err !== 'object' || err.name !== 'MulterError') return next(err);
    if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
            error: `Arquivo excede o limite máximo de ${getUploadMaxBytes()} bytes.`
        });
    }
    return res.status(400).json({ error: `Upload inválido: ${err.message}` });
}

module.exports = {
    DEFAULT_UPLOAD_MAX_BYTES,
    upload,
    uploadSingle,
    cleanupRequestUploads,
    uploadErrorHandler,
    getUploadMaxBytes
};
