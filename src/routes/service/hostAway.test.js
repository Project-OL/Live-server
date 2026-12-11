import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.IS_TEST = process.env.IS_TEST || '1';
const {
    hostAwayGraceMs, hostAwayKey, liveStreamWhere, markHostAway, isHostAway, clearHostAway, awayStreamIds,
} = await import('./hostAway.js');

const fakeRedis = () => {
    const m = new Map();
    const ttl = new Map();
    return {
        isOpen: true,
        m, ttl,
        async set(k, v, o) { m.set(k, v); if (o?.EX) ttl.set(k, o.EX); return 'OK'; },
        async get(k) { return m.has(k) ? m.get(k) : null; },
        async del(k) { return m.delete(k) ? 1 : 0; },
        async mGet(keys) { return keys.map((k) => (m.has(k) ? m.get(k) : null)); },
    };
};
const UUID = '11111111-2222-4333-8444-555555555555';
const fakePrisma = (row) => ({
    calls: [],
    liveStream: {
        async findFirst(args) { this.parent.calls.push(args); return row; },
    },
    init() { this.liveStream.parent = this; return this; },
}).init();

const withEnv = async (v, fn) => {
    const old = process.env.LIVE_HOST_AWAY_GRACE_MS;
    if (v === undefined) delete process.env.LIVE_HOST_AWAY_GRACE_MS;
    else process.env.LIVE_HOST_AWAY_GRACE_MS = v;
    try { return await fn(); } finally {
        if (old === undefined) delete process.env.LIVE_HOST_AWAY_GRACE_MS;
        else process.env.LIVE_HOST_AWAY_GRACE_MS = old;
    }
};

test('grace: 5 min by default, 0 or junk = off, capped at 15 min', async () => {
    await withEnv(undefined, () => assert.equal(hostAwayGraceMs(), 300000));
    await withEnv('', () => assert.equal(hostAwayGraceMs(), 300000));
    await withEnv('0', () => assert.equal(hostAwayGraceMs(), 0));
    await withEnv('abc', () => assert.equal(hostAwayGraceMs(), 0));
    await withEnv('120000', () => assert.equal(hostAwayGraceMs(), 120000));
    await withEnv('99999999', () => assert.equal(hostAwayGraceMs(), 900000));
});

test('stream lookup: DB id only when the ref is a UUID (id is a uuid column)', () => {
    assert.deepEqual(liveStreamWhere('room-abc'), { streamId: 'room-abc', isLive: true });
    assert.deepEqual(liveStreamWhere(UUID), { OR: [{ streamId: UUID }, { id: UUID }], isLive: true });
    assert.deepEqual(liveStreamWhere(123), { streamId: '123', isLive: true });
});

test('the host starts the grace: key with the grace as TTL, keyed by streamId', async () => {
    await withEnv(undefined, async () => {
        const r = fakeRedis();
        const p = fakePrisma({ id: UUID, streamId: 's1', userId: 'host' });
        const res = await markHostAway('s1', 'host', { prisma: p, redis: r, now: 1000 });
        assert.deepEqual(res, { ok: true, streamIdKey: 's1', graceMs: 300000 });
        assert.deepEqual(JSON.parse(r.m.get(hostAwayKey('s1'))), { userId: 'host', since: 1000 });
        assert.equal(r.ttl.get(hostAwayKey('s1')), 300);
        assert.equal(await isHostAway('s1', r), true);
    });
});

test('only the host: a viewer, an ended live or a missing id start nothing', async () => {
    const r = fakeRedis();
    const live = fakePrisma({ id: UUID, streamId: 's1', userId: 'host' });
    assert.deepEqual(await markHostAway('s1', 'viewer', { prisma: live, redis: r }), { ok: false, why: 'not_host' });
    assert.deepEqual(await markHostAway('s1', 'host', { prisma: fakePrisma(null), redis: r }), { ok: false, why: 'not_live' });
    assert.deepEqual(await markHostAway('', 'host', { prisma: live, redis: r }), { ok: false, why: 'missing' });
    assert.deepEqual(await markHostAway('s1', null, { prisma: live, redis: r }), { ok: false, why: 'missing' });
    assert.equal(r.m.size, 0);
});

test('switched off, or Redis down: nothing happens', async () => {
    const live = fakePrisma({ id: UUID, streamId: 's1', userId: 'host' });
    await withEnv('0', async () => {
        assert.deepEqual(await markHostAway('s1', 'host', { prisma: live, redis: fakeRedis() }), { ok: false, why: 'off' });
    });
    const down = { ...fakeRedis(), isOpen: false };
    assert.deepEqual(await markHostAway('s1', 'host', { prisma: live, redis: down }), { ok: false, why: 'redis' });
    assert.equal(await isHostAway('s1', down), false);
    assert.equal(await clearHostAway('s1', down), false);
    assert.equal((await awayStreamIds(['s1'], down)).size, 0);
});

test('clear: true only when a grace was running', async () => {
    const r = fakeRedis();
    await r.set(hostAwayKey('s1'), '{"userId":"host"}');
    assert.equal(await clearHostAway('s1', r), true);
    assert.equal(await clearHostAway('s1', r), false);
    assert.equal(await isHostAway('s1', r), false);
});

test('list filter: one MGET, returns the away lives only', async () => {
    const r = fakeRedis();
    await r.set(hostAwayKey('s2'), '{}');
    const away = await awayStreamIds(['s1', 's2', null, 's3'], r);
    assert.deepEqual([...away], ['s2']);
    assert.equal((await awayStreamIds([], r)).size, 0);
});
