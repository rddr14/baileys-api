'use strict';

/**
 * Rastreamento de conexões SSE ativas (P1-1).
 *
 * Compartilhado entre o stream (`src/routes/sse.js`) e o shutdown gracioso
 * (`src/http/shutdown.js`), evitando importar o router no shutdown (sem ciclos).
 *
 * Cada entrada é `{ res, heartbeat }`. `closeAllSseClients()` encerra streams
 * keep-alive imediatamente para que `server.close()` não trave esperando-os.
 */

const clients = new Set();

const SSE_MAX_CLIENTS_DEFAULT = 50;

/** Limite de conexões SSE simultâneas (`SSE_MAX_CLIENTS`, default 50). */
function getSseMaxClients() {
    const raw = Number(process.env.SSE_MAX_CLIENTS);
    if (!Number.isFinite(raw) || raw <= 0) return SSE_MAX_CLIENTS_DEFAULT;
    return Math.floor(raw);
}

/** true se ainda há vaga para uma nova conexão SSE. */
function hasSseCapacity(maxClients = getSseMaxClients()) {
    return clients.size < maxClients;
}

function addSseClient(res, heartbeat = null) {
    clients.add({ res, heartbeat });
}

function removeByResponse(res) {
    for (const client of clients) {
        if (client.res === res) {
            if (client.heartbeat) clearInterval(client.heartbeat);
            clients.delete(client);
            return true;
        }
    }
    return false;
}

function getSseClientCount() {
    return clients.size;
}

/**
 * Encerra todas as conexões SSE: limpa o heartbeat, tenta enviar um evento de
 * desligamento e fecha a resposta. Nunca lança.
 * @returns {number} quantidade de conexões encerradas.
 */
function closeAllSseClients() {
    let closed = 0;
    for (const client of Array.from(clients)) {
        if (client.heartbeat) clearInterval(client.heartbeat);
        try {
            client.res.write(`event: shutdown\ndata: ${JSON.stringify({ ok: true, timestamp: Date.now() })}\n\n`);
        } catch (_) {}
        try {
            client.res.end();
        } catch (_) {}
        clients.delete(client);
        closed += 1;
    }
    return closed;
}

module.exports = {
    SSE_MAX_CLIENTS_DEFAULT,
    getSseMaxClients,
    hasSseCapacity,
    addSseClient,
    removeByResponse,
    getSseClientCount,
    closeAllSseClients
};
