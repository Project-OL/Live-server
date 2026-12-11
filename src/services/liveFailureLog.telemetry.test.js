import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.IS_TEST = process.env.IS_TEST || '1';
const {
    sanitizeStats, recordLiveFailure, recordClientEvent, deriveSeverity, TELEMETRY_CODES, LIVE_FAILURE_KINDS,
} = await import('./liveFailureLog.service.js');

const NOW = Date.parse('2026-12-11T12:00:00Z');
const tx = (extra = {}) => ({
    area: 'stream', failureCode: 'VIDEO_TX', occurredAt: '2026-12-11T11:59:30Z', role: 'host', streamId: 's1',
    stats: { f_w: 720, f_h: 1280, f_fps: 24, f_limit: 'none', beauty: true },
    ...extra,
});

/** Runs fn with console.warn captured; returns the lines. */
const captureWarn = async (fn) => {
    const lines = [];
    const orig = console.warn;
    console.warn = (...a) => lines.push(a.join(' '));
    try {
        await fn();
    } finally {
        console.warn = orig;
    }
    return lines.filter((l) => l.startsWith('[LiveFailure]'));
};

test('stats: flat numbers, booleans and short strings only, at most 20 keys', () => {
    assert.deepEqual(sanitizeStats({ a: 1, b: true, c: 'x' }), { a: 1, b: true, c: 'x' });
    assert.equal(sanitizeStats(null), null);
    assert.equal(sanitizeStats([1, 2]), null);
    assert.equal(sanitizeStats('x'), null);
    assert.deepEqual(
        sanitizeStats({ nested: { a: 1 }, arr: [1], nan: NaN, inf: Infinity, long: 'y'.repeat(65), ok: 2 }),
        { ok: 2 },
    );
    assert.deepEqual(sanitizeStats({ 'bad key': 1, 'a.b': 2, good_key: 3 }), { good_key: 3 });
    const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, i]));
    assert.equal(Object.keys(sanitizeStats(many)).length, 20);
    assert.equal(sanitizeStats({ x: undefined, y: null }), null);
});

test('stats are stored under meta.stats next to the other meta', () => {
    const e = recordLiveFailure({
        kind: LIVE_FAILURE_KINDS.CLIENT_EVENT, code: 'NET_WEAK', meta: { screen: 'live_room' },
        stats: { score: 2, bad: { x: 1 } }, quiet: true,
    });
    assert.deepEqual(e.meta, { screen: 'live_room', stats: { score: 2 } });
    const noStats = recordLiveFailure({ kind: LIVE_FAILURE_KINDS.CLIENT_EVENT, code: 'NET_WEAK', stats: 'junk', quiet: true });
    assert.equal(noStats.meta, null);
});

test('telemetry codes are info (S4), never alerted on', () => {
    for (const c of TELEMETRY_CODES) assert.equal(deriveSeverity({ kind: 'CLIENT_EVENT', code: c }), 'S4');
    // even for a host with many viewers
    assert.equal(deriveSeverity({ kind: 'CLIENT_EVENT', code: 'VIDEO_TX', role: 'host', meta: { viewers: 50 } }), 'S4');
    // nor when the app sends its own severity
    assert.equal(deriveSeverity({ kind: 'CLIENT_EVENT', code: 'VIDEO_RX', severity: 'S0' }), 'S4');
    // other codes keep the explicit severity
    assert.equal(deriveSeverity({ kind: 'CLIENT_EVENT', code: 'NET_WEAK', severity: 'S0' }), 'S0');
});

test('telemetry is accepted, kept quiet (no warn line), and failures still log', async () => {
    let r;
    const quietLines = await captureWarn(async () => {
        r = await recordClientEvent('u', tx(), '1.0.0+30', NOW);
    });
    assert.equal(r, 'ok');
    assert.equal(quietLines.length, 0);

    const loudLines = await captureWarn(async () => {
        r = await recordClientEvent('u', { area: 'app', failureCode: 'APP_FATAL_DART', occurredAt: '2026-12-11T11:00:00Z' }, null, NOW);
    });
    assert.equal(r, 'ok');
    assert.equal(loudLines.length, 1);
});

test('telemetry with junk stats is still accepted (stats dropped, no error)', async () => {
    assert.equal(await recordClientEvent('u', tx({ stats: 'not an object' }), null, NOW), 'ok');
    assert.equal(await recordClientEvent('u', tx({ stats: undefined }), null, NOW), 'ok');
});

test('LIVE_CLIENT_TELEMETRY=off: telemetry accepted but not kept; failures unaffected', async () => {
    process.env.LIVE_CLIENT_TELEMETRY = 'off';
    try {
        assert.equal(await recordClientEvent('u', tx(), null, NOW), 'ok');
        assert.equal(await recordClientEvent('u', tx({ failureCode: 'bad code' }), null, NOW), 'bad_failureCode');
        const lines = await captureWarn(async () => {
            await recordClientEvent('u', { area: 'app', failureCode: 'APP_ANR', occurredAt: '2026-12-11T11:00:00Z' }, null, NOW);
        });
        assert.equal(lines.length, 1);
    } finally {
        delete process.env.LIVE_CLIENT_TELEMETRY;
    }
});
