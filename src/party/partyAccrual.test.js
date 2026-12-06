import { test } from "node:test";
import assert from "node:assert/strict";
import { createPartyAccrual, accrualKey, userAccrualKey, RETRY_KEY, VERIFY_SLACK_MS, CHECKPOINT_MS } from "./partyAccrual.js";
import { createPartyState } from "./partyRules.js";
import { fakeRedis } from "./fakeRedis.testutil.js";

const SID = "room1";
const T0 = Date.UTC(2026, 11, 6, 10, 0, 0);

const setup = ({ females = ["f1", "f2", "f3"], failWrites = 0, femThrows = false } = {}) => {
    const redis = fakeRedis();
    let now = T0;
    let n = 0;
    let fails = failWrites;
    const segments = [];
    const notes = [];
    const acc = createPartyAccrual({
        notify: async (uid, p) => { notes.push({ uid, ...p }); },
        dailySeconds: async (uid) => segments.filter((s) => s.userId === uid).reduce((a, s) => a + s.seconds, 0),
        redis,
        now: () => now,
        uuid: () => `acc-${++n}`,
        log: { warn() {}, error() {} },
        isVerifiedFemale: async (uid) => { if (femThrows) throw new Error("db down"); return females.includes(uid); },
        writeSegment: async (seg) => {
            if (fails > 0) { fails--; throw new Error("db down"); }
            if (!segments.some((s) => s.id === seg.id)) segments.push(seg);
            return true;
        },
    });
    return { redis, acc, segments, notes, advance: (ms) => { now += ms; }, setNow: (t) => { now = t; }, get now() { return now; } };
};

/** State with users seated: { seatNumber: userId }, optional per-seat flags. */
const room = (seats, flags = {}) => {
    const s = createPartyState({ hostId: "host", now: T0 });
    for (const [n, uid] of Object.entries(seats)) {
        s.seats[n - 1] = { userId: uid, since: T0, selfMuted: false, hostMuted: false, hostMutedUntil: null, away: false, ...(flags[uid] || {}) };
    }
    return s;
};
const lk = (entries) => new Map(Object.entries(entries).map(([uid, muted]) => [uid, { canPublish: true, hidden: false, micPublished: muted !== null, micMuted: muted }]));

test("opens only for a face-verified female on seats 2-4 with an unmuted mic in LiveKit", async () => {
    const t = setup({ females: ["f1", "f5", "fm", "fs"] });
    const state = room({ 2: "f1", 3: "male", 5: "f5", 4: "fm" }, {});
    state.seats[11] = null;
    const r = await t.acc.tick(SID, state, lk({ f1: false, male: false, f5: false, fm: true }));
    assert.equal(r.opened, 1);
    assert.deepEqual(Object.keys(await t.redis.hGetAll(accrualKey(SID))), ["f1"]);
    const ptr = JSON.parse(t.redis.m.get(userAccrualKey("f1")));
    assert.equal(ptr.sid, SID);
    assert.equal(ptr.startedAt, T0);
});

test("self-muted, host-muted or away seats don't count; no mic published doesn't count", async () => {
    const t = setup({ females: ["a", "b", "c"] });
    const state = room({ 2: "a", 3: "b", 4: "c" }, { a: { selfMuted: true }, b: { hostMuted: true }, c: { away: true } });
    assert.equal((await t.acc.tick(SID, state, lk({ a: false, b: false, c: false }))).opened, 0);
    const t2 = setup();
    assert.equal((await t2.acc.tick(SID, room({ 2: "f1" }), lk({ f1: null }))).opened, 0);
});

test("ticks advance verifiedAt; LiveKit mute closes at the last verified moment (never over-credits)", async () => {
    const t = setup();
    const state = room({ 2: "f1" });
    await t.acc.tick(SID, state, lk({ f1: false }));
    t.advance(15_000);
    await t.acc.tick(SID, state, lk({ f1: false }));
    t.advance(15_000);
    await t.acc.tick(SID, state, lk({ f1: false })); // verified at T0+30 s
    t.advance(15_000);
    const r = await t.acc.tick(SID, state, lk({ f1: true })); // muted in LiveKit at some point in the last 15 s
    assert.equal(r.closed, 1);
    assert.equal(t.segments.length, 1);
    assert.equal(t.segments[0].seconds, 30);
    assert.equal(t.segments[0].reason, "NOT_COUNTING");
    assert.equal(t.redis.m.has(userAccrualKey("f1")), false, "pointer removed");
});

test("seat event closes at min(now, verifiedAt + slack); a move between timed seats keeps counting", async () => {
    const t = setup();
    const state = room({ 2: "f1" });
    await t.acc.tick(SID, state, lk({ f1: false }));
    t.advance(5_000);
    const moved = room({ 3: "f1" });
    assert.equal(await t.acc.onSeatEffects(SID, moved, [{ type: "MOVED", userId: "f1", from: 2, to: 3 }]), 0);
    t.advance(60_000);
    const gone = room({});
    assert.equal(await t.acc.onSeatEffects(SID, gone, [{ type: "UNSEATED", userId: "f1", seat: 3, reason: "LEFT" }]), 1);
    assert.equal(t.segments[0].seconds, VERIFY_SLACK_MS / 1000, "capped at the last verification + slack");
    assert.equal(t.segments[0].reason, "UNSEATED");
});

test("mute event right after a tick closes at now", async () => {
    const t = setup();
    await t.acc.tick(SID, room({ 4: "f1" }), lk({ f1: false }));
    t.advance(7_000);
    await t.acc.onSeatEffects(SID, room({ 4: "f1" }, { f1: { selfMuted: true } }), [{ type: "MUTE_CHANGED", userId: "f1", seat: 4, selfMuted: true, hostMuted: false }]);
    assert.equal(t.segments[0].seconds, 7);
});

test("splits at 00:00 UTC and checkpoints long intervals", async () => {
    const t = setup();
    const state = room({ 2: "f1" });
    t.setNow(Date.UTC(2026, 11, 6, 23, 59, 50));
    await t.acc.tick(SID, state, lk({ f1: false }));
    t.advance(15_000); // 00:00:05 next day
    await t.acc.tick(SID, state, lk({ f1: false }));
    assert.equal(t.segments.length, 1);
    assert.equal(t.segments[0].seconds, 10);
    assert.equal(t.segments[0].reason, "DAY_SPLIT");
    assert.equal(new Date(t.segments[0].endedAt).toISOString(), "2026-12-07T00:00:00.000Z");
    const open = JSON.parse(Object.values(await t.redis.hGetAll(accrualKey(SID)))[0]);
    assert.equal(open.startedAt, Date.UTC(2026, 11, 7));

    for (let i = 0; i < CHECKPOINT_MS / 15_000 + 1; i++) {
        t.advance(15_000);
        await t.acc.tick(SID, state, lk({ f1: false }));
    }
    assert.equal(t.segments.length, 2);
    assert.equal(t.segments[1].reason, "CHECKPOINT");
    const total = t.segments.reduce((a, s) => a + s.seconds, 0);
    const openNow = JSON.parse(Object.values(await t.redis.hGetAll(accrualKey(SID)))[0]);
    assert.equal(total + (openNow.verifiedAt - openNow.startedAt) / 1000, (t.now - Date.UTC(2026, 11, 6, 23, 59, 50)) / 1000, "no second lost or double counted across splits");
});

test("a tick and a seat event closing at once write one segment", async () => {
    const t = setup();
    await t.acc.tick(SID, room({ 2: "f1" }), lk({ f1: false }));
    t.advance(10_000);
    await t.acc.tick(SID, room({ 2: "f1" }), lk({ f1: false }));
    t.advance(5_000);
    await Promise.all([
        t.acc.tick(SID, room({}), lk({})),
        t.acc.onSeatEffects(SID, room({}), [{ type: "UNSEATED", userId: "f1", seat: 2, reason: "LEFT" }]),
        t.acc.closeAll(SID),
    ]);
    assert.equal(t.segments.length, 1);
});

test("LiveKit unavailable: nothing opens or grows, open intervals are kept", async () => {
    const t = setup();
    const state = room({ 2: "f1" });
    assert.equal((await t.acc.tick(SID, state, null)).opened, 0);
    await t.acc.tick(SID, state, lk({ f1: false }));
    const before = await t.redis.hGetAll(accrualKey(SID));
    t.advance(15_000);
    await t.acc.tick(SID, state, null);
    assert.deepEqual(await t.redis.hGetAll(accrualKey(SID)), before);
});

test("party_seat_time: counting users get written + open seconds; a close sends counting:false", async () => {
    const t = setup();
    await t.acc.tick(SID, room({ 2: "f1", 3: "male" }), lk({ f1: false, male: false }));
    t.advance(30_000);
    await t.acc.tick(SID, room({ 2: "f1" }), lk({ f1: false }));
    const last = t.notes.filter((n) => n.uid === "f1").at(-1);
    assert.deepEqual(last, { uid: "f1", streamId: SID, counting: true, secondsToday: 30 });
    assert.equal(t.notes.some((n) => n.uid === "male"), false, "non-counting users get nothing");
    t.advance(5_000);
    await t.acc.onSeatEffects(SID, room({}), [{ type: "UNSEATED", userId: "f1", seat: 2, reason: "LEFT" }]);
    assert.deepEqual(t.notes.at(-1), { uid: "f1", streamId: SID, counting: false, secondsToday: 35 });
});

test("female check failure credits nothing", async () => {
    const t = setup({ femThrows: true });
    assert.equal((await t.acc.tick(SID, room({ 2: "f1" }), lk({ f1: false }))).opened, 0);
});

test("failed DB write is queued and retried", async () => {
    const t = setup({ failWrites: 1 });
    await t.acc.tick(SID, room({ 2: "f1" }), lk({ f1: false }));
    t.advance(20_000);
    await t.acc.tick(SID, room({ 2: "f1" }), lk({ f1: false }));
    t.advance(1_000);
    await t.acc.closeAll(SID);
    assert.equal(t.segments.length, 0);
    assert.equal(t.redis.m.get(RETRY_KEY).length, 1);
    assert.equal(await t.acc.retryFailed(), 1);
    assert.equal(t.segments[0].seconds, 21);
});
