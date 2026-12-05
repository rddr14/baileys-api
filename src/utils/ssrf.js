'use strict';

/**
 * Proteção anti-SSRF (fase P0-2).
 * - Mídia estrita (`assertSafeExternalUrl` / `downloadSafeBuffer`): bloqueia sempre
 *   loopback, RFC1918, CGNAT, 0.0.0.0/8, ULA e metadata de cloud.
 * - Webhook (`assertSafeWebhookUrl`): permite loopback/privados só via
 *   `WEBHOOK_ALLOWED_HOSTS`; metadata é bloqueada SEMPRE, mesmo na allowlist.
 * Sem dependências internas (Node core + axios tardio): não gera ciclos.
 */

const dns = require('dns');
const net = require('net');

const DEFAULT_MAX_BYTES = 52428800; // 50 MB
const DEFAULT_TIMEOUT_MS = 20000;
const MAX_REDIRECTS = 3;

// Erros
function ssrfError(code, message, status = 400) {
    const err = new Error(message);
    err.code = code;
    err.status = status;
    return err;
}

// Env numérica
function intFromEnv(name, fallback) {
    const raw = process.env[name];
    if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
    const parsed = Number(String(raw).trim());
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function getMediaDownloadTimeoutMs() {
    return intFromEnv('MEDIA_DOWNLOAD_TIMEOUT_MS', DEFAULT_TIMEOUT_MS);
}

function getMediaDownloadMaxBytes() {
    return intFromEnv('MEDIA_DOWNLOAD_MAX_BYTES', DEFAULT_MAX_BYTES);
}

// Parsing e classificação de IPs
function normalizeHostname(hostname) {
    const host = String(hostname || '').trim().toLowerCase();
    if (host.startsWith('[') && host.endsWith(']')) return host.slice(1, -1);
    return host;
}

function parseIpv4(ip) {
    const parts = String(ip).split('.');
    if (parts.length !== 4) return null;
    const octets = [];
    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part)) return null;
        const value = Number(part);
        if (value > 255) return null;
        octets.push(value);
    }
    return octets;
}

/** Expande um IPv6 para 8 grupos de 16 bits, ou retorna null se inválido. */
function parseIpv6(ip) {
    let addr = String(ip).toLowerCase();
    if (addr.includes('%')) addr = addr.split('%')[0]; // remove zone id
    if (!addr.includes(':')) return null;

    // IPv4 embutido no final (ex.: ::ffff:1.2.3.4)
    const lastColon = addr.lastIndexOf(':');
    const tail = addr.slice(lastColon + 1);
    if (tail.includes('.')) {
        const v4 = parseIpv4(tail);
        if (!v4) return null;
        addr = `${addr.slice(0, lastColon + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
    }

    const halves = addr.split('::');
    if (halves.length > 2) return null;
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
    const missing = 8 - left.length - right.length;
    if (halves.length === 1) {
        if (left.length !== 8) return null;
        return left.map((g) => parseInt(g, 16));
    }
    if (missing < 0) return null;
    const groups = [...left, ...Array(missing).fill('0'), ...right];
    if (groups.length !== 8) return null;
    const out = groups.map((g) => (g === '' ? NaN : parseInt(g, 16)));
    if (out.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff)) return null;
    return out;
}

function ipv4FromGroups(groups) {
    return [(groups[6] >> 8) & 0xff, groups[6] & 0xff, (groups[7] >> 8) & 0xff, groups[7] & 0xff];
}

function ipv4InCidr(octets, base, prefix) {
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    const ipNum = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
    const baseNum = ((base[0] << 24) | (base[1] << 16) | (base[2] << 8) | base[3]) >>> 0;
    return (ipNum & mask) === (baseNum & mask);
}

// Redes bloqueadas no modo estrito (mídia).
const STRICT_BLOCKED_V4 = [
    [[127, 0, 0, 0], 8],
    [[10, 0, 0, 0], 8],
    [[172, 16, 0, 0], 12],
    [[192, 168, 0, 0], 16],
    [[100, 64, 0, 0], 10],
    [[192, 0, 0, 0], 24],   // IETF protocol assignments (inclui 192.0.0.0/29)
    [[198, 18, 0, 0], 15],  // benchmarking
    [[224, 0, 0, 0], 4],    // multicast
    [[240, 0, 0, 0], 4]     // reservado
];

const METADATA_HOSTNAMES = new Set(['metadata.google.internal']);

// Metadata/link-local: bloqueado em QUALQUER modo.
const isAlwaysBlockedV4 = (o) => (o[0] === 169 && o[1] === 254) || o[0] === 0;
const isAlwaysBlockedV6 = (g) => (g[0] & 0xffc0) === 0xfe80 /* fe80::/10 */
    || (g[0] === 0xfd00 && g[1] === 0x0ec2 && g.slice(2, 7).every((n) => n === 0) && g[7] === 0x0254); // fd00:ec2::254

const isStrictBlockedV4 = (o) => isAlwaysBlockedV4(o)
    || STRICT_BLOCKED_V4.some(([base, prefix]) => ipv4InCidr(o, base, prefix));

const isStrictBlockedV6 = (g) => isAlwaysBlockedV6(g)
    || g.every((n) => n === 0)                          // ::
    || (g.slice(0, 7).every((n) => n === 0) && g[7] === 1) // ::1
    || (g[0] & 0xfe00) === 0xfc00                       // fc00::/7 ULA
    || (g[0] & 0xff00) === 0xff00;                      // ff00::/8 multicast

/** IPv4 embutido em IPv6 (mapped ::ffff:a.b.c.d ou compat ::a.b.c.d), senão null. */
function embeddedIpv4(g) {
    if (g.slice(0, 5).every((n) => n === 0) && g[5] === 0xffff) return ipv4FromGroups(g);
    if (g.slice(0, 6).every((n) => n === 0)) {
        const v4 = ipv4FromGroups(g);
        if (v4.slice(0, 3).some((n) => n !== 0)) return v4; // exclui :: e ::1
    }
    return null;
}

/**
 * Classifica um IP como bloqueado para o modo pedido.
 * @param {string} ip
 * @param {{ allowPrivate?: boolean }} [options] allowPrivate=true desarma só as
 *        regras de loopback/privados (webhook com allowlist); metadata continua bloqueada.
 */
function classifyIp(ip, { allowPrivate = false } = {}) {
    const value = normalizeHostname(ip);
    const v4 = parseIpv4(value);
    if (v4) {
        if (isAlwaysBlockedV4(v4)) return { blocked: true, reason: 'metadata/link-local' };
        if (!allowPrivate && isStrictBlockedV4(v4)) return { blocked: true, reason: 'private/loopback' };
        return { blocked: false, reason: null };
    }
    const v6 = parseIpv6(value);
    if (v6) {
        const embedded = embeddedIpv4(v6);
        if (embedded) {
            if (isAlwaysBlockedV4(embedded)) return { blocked: true, reason: 'metadata/link-local' };
            if (!allowPrivate && isStrictBlockedV4(embedded)) return { blocked: true, reason: 'private/loopback' };
        }
        if (isAlwaysBlockedV6(v6)) return { blocked: true, reason: 'metadata/link-local' };
        if (!allowPrivate && isStrictBlockedV6(v6)) return { blocked: true, reason: 'private/loopback' };
        return { blocked: false, reason: null };
    }
    return { blocked: true, reason: 'ip inválido' };
}

function isMetadataHostname(hostname) {
    const host = normalizeHostname(hostname).replace(/\.$/, '');
    return METADATA_HOSTNAMES.has(host);
}

// Allowlist de webhook
function getWebhookAllowedHosts() {
    const raw = process.env.WEBHOOK_ALLOWED_HOSTS || '';
    return raw
        .split(',')
        .map((h) => normalizeHostname(h).replace(/\.$/, ''))
        .filter(Boolean);
}

function isHostAllowlisted(hostname, allowlist) {
    const host = normalizeHostname(hostname).replace(/\.$/, '');
    return allowlist.includes(host);
}

// URL e DNS
function parseHttpUrl(rawUrl) {
    let parsed;
    try {
        parsed = new URL(String(rawUrl));
    } catch (_) {
        throw ssrfError('SSRF_INVALID_URL', 'URL inválida.');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw ssrfError('SSRF_INVALID_PROTOCOL', 'Apenas URLs http:// e https:// são permitidas.');
    }
    return parsed;
}

/** Resolve e valida todos os IPs do host. Lança erro se qualquer IP for proibido. */
async function resolveAndValidateHost(hostname, { allowPrivate = false } = {}) {
    const host = normalizeHostname(hostname);
    if (isMetadataHostname(host)) {
        throw ssrfError('SSRF_BLOCKED_METADATA', 'Host de metadata de cloud bloqueado.');
    }
    if (net.isIP(host)) {
        const result = classifyIp(host, { allowPrivate });
        if (result.blocked) {
            throw ssrfError('SSRF_BLOCKED_IP', `Destino bloqueado (${result.reason}).`);
        }
        return [{ address: host, family: net.isIP(host) }];
    }

    let records;
    try {
        records = await dns.promises.lookup(host, { all: true, verbatim: true });
    } catch (_) {
        throw ssrfError('SSRF_DNS_FAILURE', 'Não foi possível resolver o host da URL.');
    }
    if (!Array.isArray(records) || records.length === 0) {
        throw ssrfError('SSRF_DNS_FAILURE', 'Host da URL sem resolução DNS.');
    }
    for (const record of records) {
        const result = classifyIp(record.address, { allowPrivate });
        if (result.blocked) {
            throw ssrfError('SSRF_BLOCKED_IP', `Destino bloqueado (${result.reason}).`);
        }
    }
    return records;
}

/** Modo mídia: protocolo + todas as resoluções DNS/IP. Retorna a URL parseada. */
async function assertSafeExternalUrl(rawUrl) {
    const parsed = parseHttpUrl(rawUrl);
    await resolveAndValidateHost(parsed.hostname, { allowPrivate: false });
    return parsed;
}

/**
 * Modo webhook: metadata bloqueada sempre; loopback/privados apenas se o hostname
 * (ou o IP literal) constar em WEBHOOK_ALLOWED_HOSTS.
 */
async function assertSafeWebhookUrl(rawUrl) {
    const parsed = parseHttpUrl(rawUrl);
    const host = normalizeHostname(parsed.hostname);
    if (isMetadataHostname(host)) {
        throw ssrfError('SSRF_BLOCKED_METADATA', 'Host de metadata de cloud bloqueado.');
    }
    const allowlist = getWebhookAllowedHosts();
    const allowPrivate = isHostAllowlisted(host, allowlist);
    await resolveAndValidateHost(host, { allowPrivate });
    return parsed;
}

// Download estrito com redirects manuais revalidados
function axiosModule() {
    // require tardio: axios é opcional para consumers que só usam os asserts.
    return require('axios');
}

/**
 * Baixa uma URL externa de forma segura (modo estrito).
 * - Revalida cada redirect (máx. 3 saltos).
 * - Aplica timeout e limite de tamanho via env.
 * @returns {Promise<{ buffer: Buffer, contentType: string|null, status: number, finalUrl: string }>}
 */
async function downloadSafeBuffer(rawUrl, options = {}) {
    const axios = axiosModule();
    const timeout = options.timeout || getMediaDownloadTimeoutMs();
    const maxBytes = options.maxBytes || getMediaDownloadMaxBytes();
    let currentUrl = String(rawUrl);

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        await assertSafeExternalUrl(currentUrl);
        const response = await axios.get(currentUrl, {
            responseType: 'arraybuffer',
            timeout,
            maxContentLength: maxBytes,
            maxBodyLength: maxBytes,
            maxRedirects: 0,
            validateStatus: () => true
        });

        const status = response.status;
        if (status >= 300 && status < 400) {
            const location = response.headers?.location;
            if (!location) {
                throw ssrfError('SSRF_BAD_REDIRECT', 'Redirect sem cabeçalho Location.', 502);
            }
            if (hop === MAX_REDIRECTS) {
                throw ssrfError('SSRF_TOO_MANY_REDIRECTS', 'Excesso de redirects.', 502);
            }
            currentUrl = new URL(location, currentUrl).toString();
            continue;
        }
        if (status >= 400) {
            throw ssrfError('MEDIA_DOWNLOAD_HTTP_ERROR', `Download falhou com HTTP ${status}.`, 502);
        }

        const buffer = Buffer.isBuffer(response.data) ? response.data : Buffer.from(response.data || []);
        if (buffer.length > maxBytes) {
            throw ssrfError('MEDIA_DOWNLOAD_TOO_LARGE', 'Arquivo excede o tamanho máximo permitido.', 413);
        }
        return {
            buffer,
            contentType: response.headers?.['content-type'] || null,
            status,
            finalUrl: currentUrl
        };
    }
    // inalcançável, mas mantém contrato explícito
    throw ssrfError('SSRF_TOO_MANY_REDIRECTS', 'Excesso de redirects.', 502);
}

module.exports = {
    DEFAULT_MAX_BYTES,
    DEFAULT_TIMEOUT_MS,
    MAX_REDIRECTS,
    getMediaDownloadTimeoutMs,
    getMediaDownloadMaxBytes,
    getWebhookAllowedHosts,
    classifyIp,
    parseIpv4,
    parseIpv6,
    isMetadataHostname,
    assertSafeExternalUrl,
    assertSafeWebhookUrl,
    downloadSafeBuffer
};
