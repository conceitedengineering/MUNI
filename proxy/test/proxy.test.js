import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { ALLOWED_STOP_CODES, handleRequest, resetMemoryCache } from '../src/proxy.js';

const FAKE_KEY = 'test-key-0000-not-a-real-511-token';
const ENV = { API_KEY_511: FAKE_KEY, ALLOWED_ORIGINS: 'https://conceitedengineering.github.io' };
const BASE = 'https://muni-511-proxy.example.workers.dev';
const SAMPLE = JSON.stringify({
    ServiceDelivery: { StopMonitoringDelivery: { MonitoredStopVisit: [] } },
});

const realFetch = globalThis.fetch;
let upstreamCalls;

function stubUpstream(respond) {
    globalThis.fetch = async (input) => {
        upstreamCalls.push(new URL(String(input instanceof Request ? input.url : input)));
        return respond();
    };
}

function get(pathAndQuery, init) {
    return handleRequest(new Request(`${BASE}${pathAndQuery}`, init), ENV);
}

async function dump(response) {
    const headers = [...response.headers].map(([name, value]) => `${name}: ${value}`).join('\n');
    return `${response.status}\n${headers}\n${await response.text()}`;
}

beforeEach(() => {
    upstreamCalls = [];
    resetMemoryCache();
    stubUpstream(() => new Response(SAMPLE));
});

afterEach(() => {
    globalThis.fetch = realFetch;
});

test('forwards an allowlisted stop to 511 StopMonitoring for agency SF', async () => {
    const response = await get('/StopMonitoring?agency=SF&stopCode=14128');

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), JSON.parse(SAMPLE));
    assert.equal(upstreamCalls.length, 1);
    assert.equal(upstreamCalls[0].origin + upstreamCalls[0].pathname, 'https://api.511.org/transit/StopMonitoring');
    assert.equal(upstreamCalls[0].searchParams.get('agency'), 'SF');
    assert.equal(upstreamCalls[0].searchParams.get('stopCode'), '14128');
    assert.equal(upstreamCalls[0].searchParams.get('api_key'), FAKE_KEY);
});

test('allowlist covers both apps and the two extension stops', () => {
    const expected = ['14128', '13507', '14437', '13477', '15554', '17355', '17873', '17526', '13435'];
    assert.deepEqual([...ALLOWED_STOP_CODES].sort(), expected.sort());
});

test('rejects stops outside the allowlist without calling 511', async () => {
    for (const query of ['stopCode=15553', 'stopCode=1', 'stopCode=14128&stopCode=15553']) {
        const response = await get(`/StopMonitoring?agency=SF&${query}`);
        assert.ok([400, 403].includes(response.status), `${query} -> ${response.status}`);
    }
    assert.equal((await get('/StopMonitoring?agency=SF&stopCode=15553')).status, 403);
    assert.equal(upstreamCalls.length, 0);
});

test('rejects malformed or missing stop codes without calling 511', async () => {
    for (const query of ['', 'stopCode=', 'stopCode=abc', 'stopCode=14128%26agency%3DAC', 'stopCode=14128;13507']) {
        const response = await get(`/StopMonitoring?${query}`);
        assert.equal(response.status, 400, query);
    }
    assert.equal(upstreamCalls.length, 0);
});

test('rejects other agencies, other paths and other methods without calling 511', async () => {
    assert.equal((await get('/StopMonitoring?agency=AC&stopCode=14128')).status, 400);
    assert.equal((await get('/StopMonitoring?agency=SF&agency=AC&stopCode=14128')).status, 400);
    assert.equal((await get('/transit/VehicleMonitoring?agency=SF')).status, 404);
    assert.equal((await get('/StopMonitoring/extra?stopCode=14128')).status, 404);
    for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS', 'HEAD']) {
        const response = await get('/StopMonitoring?agency=SF&stopCode=14128', { method });
        assert.equal(response.status, 405, method);
        assert.equal(response.headers.get('Allow'), 'GET');
    }
    assert.equal(upstreamCalls.length, 0);
});

test('extra query parameters are not forwarded to 511', async () => {
    await get('/StopMonitoring?agency=SF&stopCode=14128&api_key=attacker&format=xml&operator_id=AC');

    const forwarded = upstreamCalls[0].searchParams;
    assert.deepEqual([...forwarded.keys()].sort(), ['agency', 'api_key', 'format', 'stopCode']);
    assert.equal(forwarded.get('api_key'), FAKE_KEY);
    assert.equal(forwarded.get('format'), 'json');
});

test('never discloses the key in a successful response', async () => {
    const output = await dump(await get('/StopMonitoring?agency=SF&stopCode=14128'));
    assert.ok(!output.includes(FAKE_KEY));
});

test('never discloses the key when 511 returns an error that echoes it', async () => {
    stubUpstream(() => new Response(`Invalid request: api_key=${FAKE_KEY}`, { status: 401 }));

    const response = await get('/StopMonitoring?agency=SF&stopCode=14128');
    assert.equal(response.status, 502);
    const output = await dump(response);
    assert.ok(!output.includes(FAKE_KEY));
    assert.deepEqual(JSON.parse(output.split('\n').pop()), { error: 'upstream_error', upstream_status: 401 });
});

test('never discloses the key when the upstream fetch throws', async () => {
    stubUpstream(() => {
        throw new TypeError(`fetch failed: https://api.511.org/transit/StopMonitoring?api_key=${FAKE_KEY}`);
    });

    const response = await get('/StopMonitoring?agency=SF&stopCode=14128');
    assert.equal(response.status, 502);
    assert.ok(!(await dump(response)).includes(FAKE_KEY));
});

test('redacts the key if 511 ever echoes it in a 200 body', async () => {
    stubUpstream(() => new Response(JSON.stringify({ debug: `api_key=${FAKE_KEY}` })));

    const response = await get('/StopMonitoring?agency=SF&stopCode=14128');
    assert.equal(response.status, 200);
    assert.ok(!(await dump(response)).includes(FAKE_KEY));
});

test('does not disclose the key on the health route or when unconfigured', async () => {
    assert.ok(!(await dump(await get('/'))).includes(FAKE_KEY));

    const unconfigured = await handleRequest(new Request(`${BASE}/StopMonitoring?agency=SF&stopCode=14128`), {});
    assert.equal(unconfigured.status, 500);
    assert.equal((await unconfigured.json()).error, 'proxy_not_configured');
    assert.equal(upstreamCalls.length, 0);
});

test('strips the byte-order mark 511 puts in front of its JSON', async () => {
    stubUpstream(() => new Response(new TextEncoder().encode(`﻿${SAMPLE}`)));

    const response = await get('/StopMonitoring?agency=SF&stopCode=14128');
    const bytes = new Uint8Array(await response.arrayBuffer());
    assert.equal(bytes[0], '{'.charCodeAt(0));
    assert.deepEqual(JSON.parse(new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)), JSON.parse(SAMPLE));
});

test('turns a non-JSON 200 from 511 into a 502 and does not cache it', async () => {
    stubUpstream(() => new Response('<html>maintenance</html>'));
    assert.equal((await get('/StopMonitoring?agency=SF&stopCode=14128')).status, 502);

    stubUpstream(() => new Response(SAMPLE));
    assert.equal((await get('/StopMonitoring?agency=SF&stopCode=14128')).status, 200);
});

test('serves repeat requests for a stop from cache', async () => {
    const first = await get('/StopMonitoring?agency=SF&stopCode=13507');
    const second = await get('/StopMonitoring?agency=SF&stopCode=13507');
    const other = await get('/StopMonitoring?agency=SF&stopCode=14437');

    assert.equal(first.headers.get('X-Proxy-Cache'), 'MISS');
    assert.equal(second.headers.get('X-Proxy-Cache'), 'HIT');
    assert.equal(other.headers.get('X-Proxy-Cache'), 'MISS');
    assert.equal(await second.text(), SAMPLE);
    assert.equal(upstreamCalls.length, 2);
});

test('concurrent requests for the same stop share one upstream call', async () => {
    const responses = await Promise.all([
        get('/StopMonitoring?agency=SF&stopCode=17355'),
        get('/StopMonitoring?agency=SF&stopCode=17355'),
        get('/StopMonitoring?agency=SF&stopCode=17355'),
    ]);

    assert.deepEqual(responses.map(response => response.status), [200, 200, 200]);
    assert.equal(upstreamCalls.length, 1);
});

test('sends CORS headers only to the allowed origin', async () => {
    const allowed = await get('/StopMonitoring?agency=SF&stopCode=14128', {
        headers: { Origin: 'https://conceitedengineering.github.io' },
    });
    const other = await get('/StopMonitoring?agency=SF&stopCode=14128', {
        headers: { Origin: 'https://example.com' },
    });
    const rejected = await get('/StopMonitoring?agency=SF&stopCode=99999', {
        headers: { Origin: 'https://conceitedengineering.github.io' },
    });

    assert.equal(allowed.headers.get('Access-Control-Allow-Origin'), 'https://conceitedengineering.github.io');
    assert.equal(other.headers.get('Access-Control-Allow-Origin'), null);
    assert.equal(rejected.headers.get('Access-Control-Allow-Origin'), 'https://conceitedengineering.github.io');
    assert.equal(allowed.headers.get('Vary'), 'Origin');
});
