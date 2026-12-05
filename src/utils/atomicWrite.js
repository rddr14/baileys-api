'use strict';

/**
 * Escrita atômica serializada de arquivos JSON (fase P1-3).
 *
 * Para cada arquivo:
 * - a escrita é feita num arquivo temporário NO MESMO diretório (`.tmp-*`),
 *   em seguida `fsync` (quando disponível) e `rename` atômico sobre o destino;
 * - todas as escritas do mesmo caminho são SERIALIZADAS por uma fila em memória
 *   (encadeada por `Promise`), garantindo leitura-modificação-escrita sem
 *   intercalação no processo (último a escrever vence, sem arquivo corrompido);
 * - falhas são propagadas ao chamador, mas NUNCA travam a fila (a próxima
 *   escrita segue normalmente).
 *
 * Sem dependências internas (apenas builtins) e sem estado de domínio, para
 * poder ser usado por `whatsapp/persistence` sem criar ciclos.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/** @type {Map<string, Promise<any>>} fila por caminho absoluto */
const queues = new Map();

function getQueueKey(filePath) {
    return path.resolve(String(filePath));
}

/** Enfileira `task` atrás das escritas pendentes do mesmo caminho. */
function enqueueByPath(filePath, task) {
    const key = getQueueKey(filePath);
    const previous = queues.get(key) || Promise.resolve();
    const next = previous.then(task, task);
    // Mantém a fila sem rejeitar (erros são só do chamador) e libera a entrada
    // quando nenhuma nova escrita chegou após esta terminar.
    const tracked = next.then(
        () => { if (queues.get(key) === tracked) queues.delete(key); },
        () => { if (queues.get(key) === tracked) queues.delete(key); }
    );
    queues.set(key, tracked);
    return next;
}

function tempPathFor(filePath) {
    const dir = path.dirname(filePath);
    const suffix = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    return path.join(dir, `.${path.basename(filePath)}.tmp-${suffix}`);
}

function tryUnlink(filePath) {
    try { fs.unlinkSync(filePath); } catch (_) {}
}

/**
 * Escrita atômica única (sem serialização): temp no mesmo diretório + fsync +
 * rename. Em falha, remove o temporário e rejeita com o erro original.
 */
async function writeFileAtomicAsync(filePath, data) {
    const target = getQueueKey(filePath);
    const tmp = tempPathFor(target);
    let handle = null;
    try {
        handle = await fs.promises.open(tmp, 'w');
        await handle.writeFile(data);
        try { await handle.sync(); } catch (_) { /* fsync indisponível/erro de fs */ }
        await handle.close();
        handle = null;
        await fs.promises.rename(tmp, target);
        return true;
    } catch (err) {
        if (handle) { try { await handle.close(); } catch (_) {} }
        tryUnlink(tmp);
        throw err;
    }
}

/**
 * Escrita atômica serializada por caminho. Retorna Promise (a fila garante
 * ordem entre chamadas concorrentes do mesmo arquivo).
 */
function writeFileAtomic(filePath, data) {
    return enqueueByPath(filePath, () => writeFileAtomicAsync(filePath, data));
}

/**
 * Leitura-modificação-escrita SERIALIZADA: `mutator(currentJson)` monta o novo
 * documento a partir do estado já persistido, e a gravação (atômica) acontece
 * dentro da mesma entrada da fila. Assim duas mutações concorrentes do mesmo
 * arquivo nunca perdem atualização (sem last-writer-wins).
 *
 * @param {string} filePath
 * @param {(current: any) => any} mutator
 * @param {{ read?: (filePath: string) => any, serialize?: (value: any) => string }} [options]
 * @returns {Promise<any>} o documento gravado
 */
function mutateJsonFile(filePath, mutator, options = {}) {
    const target = getQueueKey(filePath);
    const read = typeof options.read === 'function' ? options.read : defaultReadJson;
    const serialize = typeof options.serialize === 'function' ? options.serialize : serializeJson;
    return enqueueByPath(target, async () => {
        const current = read(target);
        const next = mutator(current);
        await writeFileAtomicAsync(target, serialize(next));
        return next;
    });
}

function defaultReadJson(filePath) {
    try {
        if (!fs.existsSync(filePath)) return {};
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (_) {
        return {};
    }
}

/** Serializa também a remoção (mantém a mesma fila da escrita). */
function removeFileSerialized(filePath) {
    const target = getQueueKey(filePath);
    return enqueueByPath(target, async () => {
        try {
            await fs.promises.rm(target, { force: true });
            return true;
        } catch (err) {
            if (err && err.code === 'ENOENT') return false;
            throw err;
        }
    });
}

/** Variante síncrona (temp + fsync + rename), usada por boot/bootstrap. */
function writeFileAtomicSync(filePath, data) {
    const target = getQueueKey(filePath);
    const tmp = tempPathFor(target);
    let fd = null;
    try {
        fd = fs.openSync(tmp, 'w');
        fs.writeFileSync(fd, data);
        try { fs.fsyncSync(fd); } catch (_) {}
        fs.closeSync(fd);
        fd = null;
        fs.renameSync(tmp, target);
        return true;
    } catch (err) {
        if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
        tryUnlink(tmp);
        throw err;
    }
}

/** Serializa um JSON com indentação de 2 espaços (formato histórico dos JSONs). */
function serializeJson(value) {
    return `${JSON.stringify(value, null, 2)}`;
}

/** Apenas para testes/diagnóstico: quantidade de arquivos com escrita pendente. */
function getPendingWriteCount() {
    return queues.size;
}

module.exports = {
    writeFileAtomic,
    writeFileAtomicAsync,
    writeFileAtomicSync,
    mutateJsonFile,
    removeFileSerialized,
    serializeJson,
    getPendingWriteCount
};
