import { test } from 'node:test';
import assert from 'node:assert/strict';
import { notifyStreamStarted } from './liveOpenAlert.service.js';

const env = { OL_NODE_REST_BASE_URL: 'http://127.0.0.1:3000/', LIVE_WEBHOOK_SECRET: 'sek' };

test('live open alert: posts hostUserId + streamId to ol-node-rest with the webhook secret', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
        calls.push({ url, init });
        return { ok: true, status: 202 };
    };
    assert.equal(await notifyStreamStarted('h1', 's1', { fetchImpl, env }), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://127.0.0.1:3000/api/v1/webhooks/live/stream-started');
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.headers['X-Live-Webhook-Secret'], 'sek');
    assert.deepEqual(JSON.parse(calls[0].init.body), { hostUserId: 'h1', streamId: 's1' });
});

test('live open alert: no config → no call', async () => {
    let called = false;
    const fetchImpl = async () => {
        called = true;
        return { ok: true };
    };
    assert.equal(await notifyStreamStarted('h1', 's1', { fetchImpl, env: {} }), false);
    assert.equal(called, false);
});

test('live open alert: a network error or non-2xx never throws', async () => {
    const boom = async () => {
        throw new Error('ECONNREFUSED');
    };
    assert.equal(await notifyStreamStarted('h1', 's1', { fetchImpl: boom, env }), false);
    const bad = async () => ({ ok: false, status: 500 });
    assert.equal(await notifyStreamStarted('h1', 's1', { fetchImpl: bad, env }), false);
});
