import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.IS_TEST = process.env.IS_TEST || '1';
const {
    hostBgGraceMs, hostBgMode, hostBgKey, markHostBackground, clearHostBackground,
    hostBackgroundOverdueMs, applyClientLifecycleEvents, _resetModeCache,
} = await import('./hostBackgroundEnd.js');

const fakeRedis = () => {
    const m = new Map();
    return {
        isOpen: true,
        m,
        async set(k, v, o) {
            if (o?.NX && m.has(k)) return null;
            m.set(k, String(v));
            return 'OK';
        },
        async get(k) { return m.has(k) ? m.get(k) : null; },
        async del(k) { return m.delete(k) ? 1 : 0; },
    };
};
const STREAM = 'room-abc';
const HOST = '11111111-2222-4333-8444-555555555555';
const prismaFor = (row) => ({ liveStream: { async findFirst() { return row; } } });
const liveRow = { id: 'db-1', streamId: STREAM, userId: HOST, roomType: 'VIDEO' };

const setup = (row = liveRow) => {
    const redis = fakeRedis();
    const sent = [];
    const deps = { redis, prisma: prismaFor(row), broadcast: (...a) => sent.push(a), now: 1_000_000 };
    return { redis, sent, deps };
};

beforeEach(() => {
    delete process.env.LIVE_HOST_BG_END_MODE;
    delete process.env.LIVE_HOST_BG_END_MS;
    _resetModeCache();
});

test('grace: 90 s default, clamped to 30 s .. 10 min', () => {
    assert.equal(hostBgGraceMs(), 90_000);
    process.env.LIVE_HOST_BG_END_MS = '5000';
    assert.equal(hostBgGraceMs(), 30_000);
    process.env.LIVE_HOST_BG_END_MS = '9999999';
    assert.equal(hostBgGraceMs(), 600_000);
    process.env.LIVE_HOST_BG_END_MS = 'junk';
    assert.equal(hostBgGraceMs(), 90_000);
});

test('mode: enforce by default, env and Redis override', async () => {
    const r = fakeRedis();
    assert.equal(await hostBgMode(r, 1), 'enforce');
    _resetModeCache();
    process.env.LIVE_HOST_BG_END_MODE = 'log';
    assert.equal(await hostBgMode(r, 1), 'log');
    _resetModeCache();
    await r.set('live:cfg:host_bg_end_mode', 'off');
    assert.equal(await hostBgMode(r, 1), 'off');
});

test('background marks the live, tells viewers, and is overdue after the grace', async () => {
    const { redis, sent, deps } = setup();
    const r = await markHostBackground(STREAM, HOST, { occurredAt: 999_000 }, deps);
    assert.equal(r.ok, true);
    assert.ok(redis.m.has(hostBgKey(STREAM)));
    assert.deepEqual(sent[0], [STREAM, 'host_network', { streamId: STREAM, state: 'reconnecting', reason: 'host_background' }]);
    assert.equal(await hostBackgroundOverdueMs(STREAM, 1_000_000 + 89_000, redis), null);
    assert.equal(await hostBackgroundOverdueMs(STREAM, 1_000_000 + 90_000, redis), 90_000);
});

test('second background keeps the first time (NX) and sends one notice', async () => {
    const { sent, deps, redis } = setup();
    await markHostBackground(STREAM, HOST, {}, deps);
    await markHostBackground(STREAM, HOST, {}, { ...deps, now: 1_050_000 });
    assert.equal(sent.length, 1);
    assert.equal(await hostBackgroundOverdueMs(STREAM, 1_090_000, redis), 90_000);
});

test('not the host, not live, party room or mode off: nothing', async () => {
    for (const row of [null, { ...liveRow, userId: 'someone-else' }, { ...liveRow, roomType: 'PARTY' }]) {
        const { redis, deps } = setup(row);
        await markHostBackground(STREAM, HOST, {}, deps);
        assert.equal(redis.m.has(hostBgKey(STREAM)), false);
    }
    process.env.LIVE_HOST_BG_END_MODE = 'off';
    _resetModeCache();
    const { redis, deps } = setup();
    await markHostBackground(STREAM, HOST, {}, deps);
    assert.equal(redis.m.has(hostBgKey(STREAM)), false);
});

test('log mode marks but does not notify', async () => {
    process.env.LIVE_HOST_BG_END_MODE = 'log';
    _resetModeCache();
    const { redis, sent, deps } = setup();
    await markHostBackground(STREAM, HOST, {}, deps);
    assert.ok(redis.m.has(hostBgKey(STREAM)));
    assert.equal(sent.length, 0);
});

test('return clears it and tells viewers back', async () => {
    const { redis, sent, deps } = setup();
    await markHostBackground(STREAM, HOST, { occurredAt: 999_000 }, deps);
    assert.equal(await clearHostBackground(STREAM, HOST, { occurredAt: 999_500 }, deps), true);
    assert.equal(redis.m.has(hostBgKey(STREAM)), false);
    assert.deepEqual(sent[1], [STREAM, 'host_network', { streamId: STREAM, state: 'back' }]);
});

test('a return reported before the background does not clear it', async () => {
    const { redis, deps } = setup();
    await markHostBackground(STREAM, HOST, { occurredAt: 999_000 }, deps);
    assert.equal(await clearHostBackground(STREAM, HOST, { occurredAt: 998_000 }, deps), false);
    assert.ok(redis.m.has(hostBgKey(STREAM)));
});

test('a late background older than the last return is ignored', async () => {
    const { redis, deps } = setup();
    await clearHostBackground(STREAM, HOST, { occurredAt: 999_500 }, deps);
    const r = await markHostBackground(STREAM, HOST, { occurredAt: 999_000 }, deps);
    assert.equal(r.why, 'stale');
    assert.equal(redis.m.has(hostBgKey(STREAM)), false);
});

test('clear by user when the report has no streamId (VIDEO_TX without stream)', async () => {
    const { redis, deps } = setup();
    await markHostBackground(STREAM, HOST, { occurredAt: 999_000 }, deps);
    assert.equal(await clearHostBackground(null, HOST, { occurredAt: 999_900 }, deps), true);
    assert.equal(redis.m.has(hostBgKey(STREAM)), false);
});

test('clear with the DB id finds the room key', async () => {
    const { redis, deps } = setup();
    await markHostBackground('db-1', HOST, {}, deps);
    assert.ok(redis.m.has(hostBgKey(STREAM)));
    assert.equal(await clearHostBackground('db-1', HOST, {}, deps), true);
    assert.equal(redis.m.has(hostBgKey(STREAM)), false);
});

test('batch: background then resume in one batch, out of array order -> not away', async () => {
    const { redis, deps } = setup();
    await applyClientLifecycleEvents(HOST, [
        { failureCode: 'HOST_RESUME', role: 'host', streamId: STREAM, occurredAt: new Date(999_500).toISOString() },
        { failureCode: 'HOST_BACKGROUND', role: 'host', streamId: STREAM, occurredAt: new Date(999_000).toISOString() },
    ], deps);
    assert.equal(redis.m.has(hostBgKey(STREAM)), false);
});

test('batch: background alone marks; later VIDEO_TX from the host clears', async () => {
    const { redis, deps } = setup();
    await applyClientLifecycleEvents(HOST, [
        { failureCode: 'VIDEO_TX', role: 'host', streamId: null, occurredAt: new Date(998_000).toISOString() },
        { failureCode: 'HOST_BACKGROUND', role: 'host', streamId: STREAM, occurredAt: new Date(999_000).toISOString() },
    ], deps);
    assert.ok(redis.m.has(hostBgKey(STREAM)));
    await applyClientLifecycleEvents(HOST, [
        { failureCode: 'VIDEO_TX', role: 'host', occurredAt: new Date(999_600).toISOString() },
    ], deps);
    assert.equal(redis.m.has(hostBgKey(STREAM)), false);
});

test('batch: viewer JOIN_TIMING does not clear a host background', async () => {
    const { redis, deps } = setup();
    await markHostBackground(STREAM, HOST, { occurredAt: 999_000 }, deps);
    await applyClientLifecycleEvents(HOST, [
        { failureCode: 'JOIN_TIMING', role: 'viewer', streamId: 'other-room', occurredAt: new Date(999_600).toISOString() },
    ], deps);
    assert.ok(redis.m.has(hostBgKey(STREAM)));
});
