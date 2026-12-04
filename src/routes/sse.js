const express = require('express');
const router = express.Router();

// ==========================================
// 0. SSE HUB DE ATENDIMENTO EM TEMPO REAL
// ==========================================

const atendimentoSseClients = new Set();

function broadcastAtendimentoSse(payload) {
    const dataStr = `event: atendimento\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const clientRes of atendimentoSseClients) {
        try {
            clientRes.write(dataStr);
        } catch (_) {
            atendimentoSseClients.delete(clientRes);
        }
    }
}

router.get('/atendimento-events/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
        res.flushHeaders();
    }

    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, timestamp: Date.now() })}\n\n`);
    atendimentoSseClients.add(res);

    const heartbeat = setInterval(() => {
        try {
            res.write(`: heartbeat ${Date.now()}\n\n`);
        } catch (_) {
            clearInterval(heartbeat);
            atendimentoSseClients.delete(res);
        }
    }, 25000);

    req.on('close', () => {
        clearInterval(heartbeat);
        atendimentoSseClients.delete(res);
    });
});

router.post('/atendimento-events/emit', (req, res) => {
    const body = req.body || {};
    const payload = {
        event: body.event || 'updated',
        atendimento_id: body.atendimento_id || null,
        session: body.session || null,
        phone: body.phone || null,
        timestamp: body.timestamp || Date.now(),
        payload: body.payload || {}
    };
    broadcastAtendimentoSse(payload);
    res.json({ success: true, clients: atendimentoSseClients.size });
});

module.exports = router;
