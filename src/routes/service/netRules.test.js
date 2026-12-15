import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.IS_TEST = process.env.IS_TEST || '1';
const { mergeNetRules, DEFAULT_NET_RULES } = await import('./netRules.js');
const { prefetchTokensService, PREFETCH_MAX_IDS } = await import('./prefetchTokens.js');

test('net rules: defaults match the fixing sheet (6 bad of 10, clear after 5 good)', () => {
    const r = mergeNetRules(null);
    assert.equal(r.windowSec, 10);
    assert.equal(r.enterBad, 6);
    assert.equal(r.exitGood, 5);
    assert.equal(r.minShowMs, 5000);
    assert.deepEqual(r.host, { lossPct: 5, rttMs: 600, minUploadKbps: 400 });
    assert.deepEqual(r.viewer, { lossPct: 5, jitterMs: 100 });
});

test('net rules: valid overrides merge, bad or out-of-range values are ignored', () => {
    const r = mergeNetRules({ enterBad: 7, windowSec: 12, host: { lossPct: 8, rttMs: 'x' }, viewer: { jitterMs: 99999 }, version: 3, junk: 1 });
    assert.equal(r.enterBad, 7);
    assert.equal(r.windowSec, 12);
    assert.equal(r.host.lossPct, 8);
    assert.equal(r.host.rttMs, 600);
    assert.equal(r.viewer.jitterMs, 100);
    assert.equal(r.version, 3);
    assert.equal(r.junk, undefined);
    assert.equal(mergeNetRules({ enterBad: 9, windowSec: 5 }).enterBad, 5, 'never more bad seconds than the window');
    assert.equal(DEFAULT_NET_RULES.host.lossPct, 5, 'defaults are not changed by a merge');
});

test('prefetch tokens: only lives the user could join get a token', async () => {
    const streams = {
        live: { streamId: 'live', isLive: true, userId: 'h1', roomType: 'VIDEO' },
        ended: { streamId: 'ended', isLive: false, userId: 'h2' },
        party: { streamId: 'party', isLive: true, userId: 'h3', roomType: 'PARTY' },
        own: { streamId: 'own', isLive: true, userId: 'me', roomType: 'VIDEO' },
        kicked: { streamId: 'kicked', isLive: true, userId: 'h4', roomType: 'VIDEO' },
        locked: { streamId: 'locked', isLive: true, userId: 'h5', roomType: 'VIDEO' },
    };
    const deps = {
        getStream: async (id) => streams[id] || null,
        isKicked: async (sid) => (sid === 'kicked' ? 120 : null),
        hasPassword: async (sid) => sid === 'locked',
        viewerToken: async (room, uid) => `tok:${room}:${uid}`,
    };
    const one = async (id) => (await prefetchTokensService('me', [id], deps))[0];
    assert.deepEqual(await one('live'), { id: 'live', streamId: 'live', token: 'tok:live:me' });
    assert.equal((await one('ended')).reason, 'NOT_LIVE');
    assert.equal((await one('missing')).reason, 'NOT_LIVE');
    assert.equal((await one('party')).reason, 'PARTY');
    assert.equal((await one('own')).reason, 'OWN_LIVE');
    assert.equal((await one('kicked')).reason, 'KICKED');
    assert.equal((await one('locked')).reason, 'PASSWORD');
    const many = await prefetchTokensService('me', ['live', 'live', 'ended', 'party', 'own'], deps);
    assert.equal(many.length, PREFETCH_MAX_IDS, 'duplicates dropped, at most 3');
    const broken = await prefetchTokensService('me', ['x'], { ...deps, getStream: async () => { throw new Error('db'); } });
    assert.equal(broken[0].reason, 'ERROR');
});
