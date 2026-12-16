import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.IS_TEST = process.env.IS_TEST || '1';
const {
    stateFromFacts, publishLiveState, currentLiveState, handleHostSwitching, handleHostNet,
    handleLivekitStateEvent, endedPayload, switchingKey, hostNetKey, lkLeftKey, lastStateKey,
    _resetRoomHosts, clearHostLkLeft,
} = await import('./liveState.js');
const { hostBgKey } = await import('./hostBackgroundEnd.js');
const { _resetCfgCache } = await import('../../utils/liveCfg.js');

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
        async mGet(keys) { return keys.map((k) => (m.has(k) ? m.get(k) : null)); },
        async del(k) { return m.delete(k) ? 1 : 0; },
    };
};
const S = 'room-1';
const HOST = 'host-1';
const T0 = 1_000_000;
const hostSocket = { data: { isHost: true, streamId: S } };
const noDb = { liveStream: { async findFirst() { throw new Error('no db expected'); } } };

const setup = (now = T0) => {
    const redis = fakeRedis();
    const sent = [];
    const deps = { redis, now, prisma: noDb, broadcast: async (...a) => sent.push(a) };
    return { redis, sent, deps };
};

beforeEach(() => {
    delete process.env.LIVE_STATE_MODE;
    _resetCfgCache();
    _resetRoomHosts();
});

test('state priority: away > camera off > switching > reconnecting > host weak > live', () => {
    const lk = JSON.stringify({ at: T0 - 5000, reason: 'SIGNAL_CLOSE' });
    const all = { bg: '{}', cameraOff: '1', switching: '1', lkLeft: lk, net: 'weak' };
    assert.deepEqual(stateFromFacts(all, T0), { state: 'away', reason: 'host_background' });
    assert.equal(stateFromFacts({ ...all, bg: null }, T0).state, 'camera_off');
    assert.equal(stateFromFacts({ ...all, bg: null, cameraOff: null }, T0).state, 'switching');
    assert.deepEqual(stateFromFacts({ lkLeft: lk, net: 'weak' }, T0), { state: 'reconnecting', reason: 'SIGNAL_CLOSE' });
    assert.equal(stateFromFacts({ net: 'weak' }, T0).state, 'host_weak');
    assert.equal(stateFromFacts({}, T0).state, 'live');
});

test('reconnecting shows only after 3 s out of LiveKit (a blip says nothing)', () => {
    const at = (ms) => JSON.stringify({ at: T0 - ms });
    assert.equal(stateFromFacts({ lkLeft: at(1000) }, T0).state, 'live');
    assert.equal(stateFromFacts({ lkLeft: at(2999) }, T0).state, 'live');
    assert.equal(stateFromFacts({ lkLeft: at(3000) }, T0).state, 'reconnecting');
    assert.equal(stateFromFacts({ lkLeft: 'junk' }, T0).state, 'live');
});

test('publish sends only changes, and nothing for a first-seen healthy live', async () => {
    const { redis, sent, deps } = setup();
    assert.equal(await publishLiveState(S, deps), null, 'first tick, live: silent');
    await redis.set(hostBgKey(S), JSON.stringify({ userId: HOST }));
    assert.equal(await publishLiveState(S, deps), 'away');
    assert.equal(await publishLiveState(S, deps), null, 'same state: not sent again');
    await redis.del(hostBgKey(S));
    assert.equal(await publishLiveState(S, { ...deps, now: T0 + 9000 }), 'live', 'back: live is sent');
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[0], [S, 'live_state', { streamId: S, state: 'away', reason: 'host_background', since: T0 }]);
    assert.deepEqual(sent[1], [S, 'live_state', { streamId: S, state: 'live', since: T0 + 9000 }]);
});

test('mode: log stores and logs but sends nothing; off does nothing; Redis overrides env', async () => {
    const { redis, sent, deps } = setup();
    await redis.set(hostBgKey(S), '{}');
    process.env.LIVE_STATE_MODE = 'log';
    assert.equal(await publishLiveState(S, deps), 'away');
    assert.equal(sent.length, 0);
    _resetCfgCache();
    await redis.set('live:cfg:live_state_mode', 'off');
    await redis.del(lastStateKey(S));
    assert.equal(await publishLiveState(S, deps), null);
    assert.equal(redis.m.has(lastStateKey(S)), false);
});

test('current state for a joining viewer keeps the original since', async () => {
    const { redis, deps } = setup();
    await redis.set('stream:camera_off_at:' + S, String(T0));
    await publishLiveState(S, deps);
    const p = await currentLiveState(S, { redis, now: T0 + 60_000 });
    assert.deepEqual(p, { streamId: S, state: 'camera_off', since: T0 });
});

test('host_switching start / end, from the host only', async () => {
    const { redis, sent, deps } = setup();
    assert.equal(await handleHostSwitching(hostSocket, HOST, { streamId: S, phase: 'start' }, deps), true);
    assert.equal(redis.m.get(switchingKey(S)), '1');
    assert.equal(sent.at(-1)[2].state, 'switching');
    assert.equal(await handleHostSwitching(hostSocket, HOST, { streamId: S, phase: 'end' }, deps), true);
    assert.equal(redis.m.has(switchingKey(S)), false);
    assert.equal(sent.at(-1)[2].state, 'live');
    assert.equal(await handleHostSwitching(hostSocket, HOST, { streamId: S, phase: 'nope' }, deps), false);

    const viewerDb = { liveStream: { async findFirst() { return { id: 'd', streamId: S, userId: HOST, roomType: 'VIDEO' }; } } };
    const viewer = { data: { isHost: false, streamId: S } };
    assert.equal(await handleHostSwitching(viewer, 'someone-else', { streamId: S, phase: 'start' }, { ...deps, prisma: viewerDb }), false);
    const partyDb = { liveStream: { async findFirst() { return { id: 'd', streamId: S, userId: HOST, roomType: 'PARTY' }; } } };
    assert.equal(await handleHostSwitching({ data: {} }, HOST, { streamId: S, phase: 'start' }, { ...deps, prisma: partyDb }), false);
});

test('host_net weak is hidden behind away, switching and camera off', async () => {
    const { redis, sent, deps } = setup();
    await handleHostNet(hostSocket, HOST, { streamId: S, state: 'weak' }, deps);
    assert.equal(redis.m.get(hostNetKey(S)), 'weak');
    assert.equal(sent.at(-1)[2].state, 'host_weak');
    await handleHostSwitching(hostSocket, HOST, { streamId: S, phase: 'start' }, deps);
    assert.equal(sent.at(-1)[2].state, 'switching');
    await handleHostSwitching(hostSocket, HOST, { streamId: S, phase: 'end' }, deps);
    assert.equal(sent.at(-1)[2].state, 'host_weak');
    await handleHostNet(hostSocket, HOST, { streamId: S, state: 'ok' }, deps);
    assert.equal(sent.at(-1)[2].state, 'live');
    assert.equal(await handleHostNet(hostSocket, HOST, { streamId: S, state: 'poor' }, deps), false);
});

test('LiveKit webhook: host abnormal leave is stored, rejoin clears and publishes', async () => {
    const { redis, sent, deps } = setup();
    const db = { liveStream: { async findFirst() { return { userId: HOST, roomType: 'VIDEO' }; } } };
    const d = { ...deps, prisma: db };
    const ev = (event, identity, disconnectReason) => ({ event, room: { name: S }, participant: { identity, disconnectReason } });

    assert.equal(await handleLivekitStateEvent(ev('participant_left', 'viewer-9', 'SIGNAL_CLOSE'), d), null, 'viewers ignored');
    assert.equal(await handleLivekitStateEvent(ev('participant_left', HOST, 'CLIENT_INITIATED'), d), null, 'a normal leave is not a drop');
    assert.equal(await handleLivekitStateEvent(ev('participant_left', HOST, 'SIGNAL_CLOSE'), d), 'left');
    assert.ok(redis.m.has(lkLeftKey(S)));
    assert.equal(sent.length, 0, 'not shown before 3 s');
    assert.equal(await publishLiveState(S, { ...deps, now: T0 + 4000 }), 'reconnecting');
    assert.equal(await handleLivekitStateEvent(ev('participant_joined', HOST), { ...d, now: T0 + 6000 }), 'joined');
    assert.equal(redis.m.has(lkLeftKey(S)), false);
    assert.equal(sent.at(-1)[2].state, 'live');
});

test('a missed rejoin webhook: the presence check clears the marker and publishes live', async () => {
    const { redis, sent, deps } = setup(T0 + 4000);
    await redis.set(lkLeftKey(S), JSON.stringify({ at: T0, reason: 'SIGNAL_CLOSE' }));
    assert.equal(await publishLiveState(S, deps), 'reconnecting');
    assert.equal(await clearHostLkLeft(S, deps), true);
    assert.equal(redis.m.has(lkLeftKey(S)), false);
    assert.equal(sent.at(-1)[2].state, 'live');
    const before = sent.length;
    assert.equal(await clearHostLkLeft(S, deps), false, 'no marker: nothing removed');
    assert.equal(sent.length, before, 'and nothing sent');
    assert.equal(await clearHostLkLeft(S, { ...deps, redis: { isOpen: false } }), false);
});

test('ended payload carries reason and message', () => {
    const p = endedPayload(S, { reason: 'HOST_BACKGROUND', message: 'Live stream ended because the host left the app.' });
    assert.equal(p.state, 'ended');
    assert.equal(p.reason, 'HOST_BACKGROUND');
    assert.equal(p.message, 'Live stream ended because the host left the app.');
    assert.deepEqual(Object.keys(endedPayload(S, {})).sort(), ['since', 'state', 'streamId']);
});
