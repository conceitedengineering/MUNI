// Read-only proxy in front of 511.org StopMonitoring.
//
// The 511 API key lives in the Worker secret API_KEY_511 and never leaves
// this file: it is only ever written into the upstream URL. Clients call
//
//   GET /StopMonitoring?agency=SF&stopCode=14128
//
// and get back 511's JSON unchanged (minus the byte-order mark).

const UPSTREAM_URL = 'https://api.511.org/transit/StopMonitoring';
const AGENCY = 'SF';
const CACHE_TTL_SECONDS = 25;
const UPSTREAM_TIMEOUT_MS = 8000;

// Only these stops are ever forwarded to 511.
export const ALLOWED_STOP_CODES = new Set([
    // MUNI app (conceitedengineering/MUNI)
    '14128', // 19 outbound (also the Chrome new-tab extension)
    '13507', // 48 outbound (also the Chrome new-tab extension)
    '14437', // 19 inbound
    '13477', // 48 inbound
    '15554', // 14 / 49 card shown with 48 inbound
    // TTT app (conceitedengineering/TTT)
    '17355', // T outbound
    '17873', // T inbound
    '17526', // top strip, outbound
    '13435', // top strip, inbound
]);

const DEFAULT_ALLOWED_ORIGINS = ['https://conceitedengineering.github.io'];

// Per-isolate cache and in-flight de-duplication. The Cache API (below) is
// the shared layer; this one also covers hosts where the Cache API is a no-op.
const memoryCache = new Map(); // stopCode -> { body, expiresAt }
const inFlight = new Map(); // stopCode -> Promise<{ body } | { error }>

export function resetMemoryCache() {
    memoryCache.clear();
    inFlight.clear();
}

export async function handleRequest(request, env = {}, ctx) {
    const cors = corsHeaders(request, env);
    try {
        return await route(request, env, ctx, cors);
    } catch {
        // Deliberately no error detail: an exception message could carry the upstream URL.
        return json({ error: 'internal_error' }, 500, cors);
    }
}

async function route(request, env, ctx, cors) {
    if (request.method !== 'GET') {
        return json({ error: 'method_not_allowed' }, 405, { ...cors, Allow: 'GET' });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (path === '/') {
        return json({ ok: true, service: 'muni-511-proxy', configured: Boolean(env.API_KEY_511) }, 200, cors);
    }
    if (path !== '/StopMonitoring') {
        return json({ error: 'not_found' }, 404, cors);
    }

    const agencies = url.searchParams.getAll('agency');
    if (agencies.some(agency => agency !== AGENCY)) {
        return json({ error: 'agency_not_allowed' }, 400, cors);
    }

    const stopCodes = url.searchParams.getAll('stopCode');
    if (stopCodes.length !== 1 || !/^\d{1,6}$/.test(stopCodes[0])) {
        return json({ error: 'invalid_stop_code' }, 400, cors);
    }
    const stopCode = stopCodes[0];
    if (!ALLOWED_STOP_CODES.has(stopCode)) {
        return json({ error: 'stop_not_allowed' }, 403, cors);
    }

    if (!env.API_KEY_511) {
        return json({ error: 'proxy_not_configured' }, 500, cors);
    }

    const cached = await readCache(request, stopCode);
    if (cached !== null) {
        return stopMonitoringResponse(cached, 'HIT', cors);
    }

    let pending = inFlight.get(stopCode);
    if (!pending) {
        pending = fetchUpstream(stopCode, env.API_KEY_511).finally(() => inFlight.delete(stopCode));
        inFlight.set(stopCode, pending);
    }
    const result = await pending;

    if (result.error) {
        return json({ error: result.error, upstream_status: result.upstreamStatus }, 502, cors);
    }

    writeCache(request, stopCode, result.body, ctx);
    return stopMonitoringResponse(result.body, 'MISS', cors);
}

async function fetchUpstream(stopCode, apiKey) {
    const upstream = new URL(UPSTREAM_URL);
    upstream.searchParams.set('api_key', apiKey);
    upstream.searchParams.set('agency', AGENCY);
    upstream.searchParams.set('stopCode', stopCode);
    upstream.searchParams.set('format', 'json');

    let response;
    let text;
    try {
        response = await fetch(upstream, {
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        });
        text = await response.text();
    } catch {
        return { error: 'upstream_unreachable' };
    }

    // The upstream body is never forwarded on failure, only its status code.
    if (!response.ok) {
        return { error: 'upstream_error', upstreamStatus: response.status };
    }

    // 511 prefixes its JSON with a byte-order mark.
    const body = redact(text.replace(/^﻿+/, ''), apiKey);
    try {
        JSON.parse(body);
    } catch {
        return { error: 'upstream_bad_response', upstreamStatus: response.status };
    }
    return { body };
}

// Belt and braces: 511 does not echo the key, but if it ever did it stops here.
function redact(text, apiKey) {
    return text.includes(apiKey) ? text.split(apiKey).join('[redacted]') : text;
}

function cacheKey(request, stopCode) {
    return new Request(new URL(`/__cache/StopMonitoring?stopCode=${stopCode}`, request.url), { method: 'GET' });
}

async function readCache(request, stopCode) {
    const entry = memoryCache.get(stopCode);
    if (entry && entry.expiresAt > Date.now()) {
        return entry.body;
    }
    memoryCache.delete(stopCode);

    try {
        const hit = await globalThis.caches?.default?.match(cacheKey(request, stopCode));
        if (hit) {
            return await hit.text();
        }
    } catch {
        // Cache API unavailable: fall through to the upstream.
    }
    return null;
}

function writeCache(request, stopCode, body, ctx) {
    memoryCache.set(stopCode, { body, expiresAt: Date.now() + CACHE_TTL_SECONDS * 1000 });

    try {
        const cache = globalThis.caches?.default;
        if (!cache) {
            return;
        }
        const stored = new Response(body, {
            headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': `public, max-age=${CACHE_TTL_SECONDS}`,
            },
        });
        const write = cache.put(cacheKey(request, stopCode), stored).catch(() => {});
        ctx?.waitUntil?.(write);
    } catch {
        // Cache API unavailable: the in-memory copy still applies.
    }
}

function allowedOrigins(env) {
    const configured = typeof env.ALLOWED_ORIGINS === 'string'
        ? env.ALLOWED_ORIGINS.split(',').map(origin => origin.trim()).filter(Boolean)
        : [];
    return configured.length > 0 ? configured : DEFAULT_ALLOWED_ORIGINS;
}

function corsHeaders(request, env) {
    const headers = { Vary: 'Origin' };
    const origin = request.headers.get('Origin');
    if (origin && allowedOrigins(env).includes(origin)) {
        headers['Access-Control-Allow-Origin'] = origin;
    }
    return headers;
}

function stopMonitoringResponse(body, cacheStatus, cors) {
    return new Response(body, {
        status: 200,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            // The proxy does the caching; browsers always ask, as they did with 511 directly.
            'Cache-Control': 'no-store',
            'X-Proxy-Cache': cacheStatus,
            ...cors,
        },
    });
}

function json(payload, status, headers) {
    return new Response(JSON.stringify(payload), {
        status,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            ...headers,
        },
    });
}
