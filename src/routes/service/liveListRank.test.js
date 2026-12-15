import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.IS_TEST = process.env.IS_TEST || '1';
const { healthFromFacts, rankStreams, readListHealth, rankedPage, hostTagPriority, _resetListCache } = await import('./liveListRank.js');

const T0 = 10_000_000;

test('hidden: away, away grace, no video 90 s, out of LiveKit 90 s', () => {
    assert.equal(healthFromFacts({ bg: '{}' }, T0).hidden, true);
    assert.equal(healthFromFacts({ away: '{}' }, T0).hidden, true);
    assert.equal(healthFromFacts({ noVideoSince: String(T0 - 90_000) }, T0).hidden, true);
    assert.deepEqual(healthFromFacts({ noVideoSince: String(T0 - 30_000) }, T0), { hidden: false, rank: 1 });
    assert.equal(healthFromFacts({ lkLeft: JSON.stringify({ at: T0 - 91_000 }) }, T0).hidden, true);
    assert.deepEqual(healthFromFacts({ lkLeft: JSON.stringify({ at: T0 - 5000 }) }, T0), { hidden: false, rank: 1 });
    assert.deepEqual(healthFromFacts({ cameraOff: '1' }, T0), { hidden: false, rank: 1 });
    assert.deepEqual(healthFromFacts({ net: 'weak' }, T0), { hidden: false, rank: 1 });
    assert.deepEqual(healthFromFacts({}, T0), { hidden: false, rank: 0 });
});

test('tag priority', () => {
    assert.equal(hostTagPriority(['Celebrity Host']), 1);
    assert.equal(hostTagPriority(['royal']), 2);
    assert.equal(hostTagPriority(['vip']), 3);
    assert.equal(hostTagPriority(null), 3);
});

test('order: healthy first, then celebrity / royal, then viewers, then newest', () => {
    const at = (m) => new Date(T0 + m * 60_000);
    const streams = [
        { streamId: 'a', userId: 'normal', startedAt: at(1) },
        { streamId: 'b', userId: 'celeb', startedAt: at(0) },
        { streamId: 'c', userId: 'celeb-camoff', startedAt: at(5) },
        { streamId: 'd', userId: 'normal2', startedAt: at(2) },
        { streamId: 'e', userId: 'normal3', startedAt: at(3) },
        { streamId: 'f', userId: 'away', startedAt: at(9) },
    ];
    const health = new Map([
        ['a', { hidden: false, rank: 0, viewers: 3 }],
        ['b', { hidden: false, rank: 0, viewers: 1 }],
        ['c', { hidden: false, rank: 1, viewers: 50 }],
        ['d', { hidden: false, rank: 0, viewers: 3 }],
        ['e', { hidden: false, rank: 0, viewers: 9 }],
        ['f', { hidden: true, rank: 1, viewers: 99 }],
    ]);
    const tags = { celeb: ['celebrity host'], 'celeb-camoff': ['celebrity host'] };
    const order = rankStreams(streams, health, (u) => tags[u] || []).map((s) => s.streamId);
    assert.deepEqual(order, ['b', 'e', 'd', 'a', 'c']);
});

const fakeRedis = (vals = {}, sets = {}) => ({
    isOpen: true,
    async mGet(keys) { return keys.map((k) => vals[k] ?? null); },
    async sCard(k) { return sets[k] ?? 0; },
});

test('readListHealth reads all facts in one MGET and counts viewers', async () => {
    let mgets = 0;
    const r = fakeRedis({ 'stream:host_bg:x': '{}', 'stream:camera_off_at:y': '1' }, { 'stream:active:y': 4 });
    const counting = { ...r, async mGet(k) { mgets += 1; return r.mGet(k); } };
    const h = await readListHealth([{ streamId: 'x' }, { streamId: 'y' }, { streamId: 'z' }], { redis: counting, now: T0 });
    assert.equal(mgets, 1);
    assert.equal(h.get('x').hidden, true);
    assert.deepEqual(h.get('y'), { hidden: false, rank: 1, viewers: 4 });
    assert.deepEqual(h.get('z'), { hidden: false, rank: 0, viewers: 0 });
});

test('rankedPage pages the whole ranked list and caches it for 3 s', async () => {
    _resetListCache();
    let loads = 0;
    const rows = Array.from({ length: 25 }, (_, i) => ({ streamId: `s${i}`, userId: `u${i}`, startedAt: new Date(T0 + i) }));
    const args = {
        rows: async () => { loads += 1; return rows; },
        cacheKey: 'VIDEO|all',
        loadTags: async () => new Map([['u3', ['royal host']]]),
        redis: fakeRedis({}, { 'stream:active:s7': 10 }),
    };
    const p1 = await rankedPage({ ...args, skip: 0, take: 20, now: T0 });
    assert.equal(p1.total, 25);
    assert.deepEqual(p1.streams.slice(0, 3).map((s) => s.streamId), ['s3', 's7', 's24'], 'royal first, then most viewers, then newest');
    const p2 = await rankedPage({ ...args, skip: 20, take: 20, now: T0 + 2000 });
    assert.equal(p2.streams.length, 5);
    assert.equal(loads, 1, 'second page from the cache');
    await rankedPage({ ...args, skip: 0, take: 20, now: T0 + 3500 });
    assert.equal(loads, 2, 'cache expired');
    await rankedPage({ ...args, cacheKey: null, skip: 0, take: 20, now: T0 + 3600 });
    assert.equal(loads, 3, 'no cache key: always fresh');
});
