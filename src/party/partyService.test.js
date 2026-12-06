import { test } from "node:test";
import assert from "node:assert/strict";
import { createPartyStore } from "./partyStore.js";
import { createPartyService, GRACE_TIMER, MUTE_TIMER, PARTY_SEAT_GRACE_MS, LK_MISS_PASSES } from "./partyService.js";
import { HOST_MUTE_MS } from "./partyRules.js";
import { fakeRedis } from "./fakeRedis.testutil.js";
import { createPartyAccrual } from "./partyAccrual.js";

const fakeAccrual = (redis, now) =>
    createPartyAccrual({
        redis, now, log: quiet, isVerifiedFemale: async () => true, writeSegment: async () => true,
        notify: async () => { }, dailySeconds: async () => 0,
    });

const SID = "room1";
const HOST = "host";
const quiet = { warn() {}, error() {} };

const setup = ({ admins = [], restricted = [], mystery = [] } = {}) => {
    const redis = fakeRedis();
    let now = 1_000_000;
    const calls = { perms: [], room: [], user: [], timers: [], cancels: [] };
    const svc = createPartyService({
        redis,
        store: createPartyStore({ redis, log: quiet }),
        accrual: fakeAccrual(redis, () => now),
        now: () => now,
        log: quiet,
        lookups: {
            isRoomAdmin: async (_sid, uid) => admins.includes(uid),
            adminIds: async () => admins,
            isRestricted: async (uid) => restricted.includes(uid),
            card: async (_sid, uid) => mystery.includes(uid)
                ? { userId: null, name: "Mystery", avatarUrl: null, publicId: null, isMystery: true }
                : { userId: uid, name: uid.toUpperCase(), avatarUrl: null, publicId: null, isMystery: false },
            staffCard: async (uid) => ({ userId: uid, name: uid.toUpperCase(), avatarUrl: null, publicId: null }),
        },
        emit: {
            toRoom: async (sid, event, data) => calls.room.push({ sid, event, data }),
            toUser: async (uid, event, data) => calls.user.push({ uid, event, data }),
        },
        livekit: {
            setPermission: async (sid, uid, speaker) => { calls.perms.push({ uid, speaker }); return "ok"; },
            list: async () => new Map(),
        },
        timers: {
            schedule: async (kind, key, at, payload) => calls.timers.push({ kind, key, at, payload }),
            cancel: async (kind, key) => calls.cancels.push({ kind, key }),
        },
    });
    const reset = () => { for (const k of Object.keys(calls)) calls[k].length = 0; };
    return { svc, redis, calls, reset, advance: (ms) => { now += ms; }, get now() { return now; } };
};

const join = async (t, uid) => t.svc.onSocketJoin(SID, uid);

test("request → approve: permission granted, snapshot to the room, queue to staff, user told", async () => {
    const t = setup({ admins: ["adm"] });
    await t.svc.startParty(SID, HOST);
    await join(t, "a");

    const r1 = await t.svc.runUserAction(SID, "a", { type: "REQUEST" });
    assert.equal(r1.ok, true);
    const q = t.calls.user.filter((c) => c.event === "party_queue");
    assert.deepEqual(q.map((c) => c.uid).sort(), ["adm", HOST], "host and admins see the queue");
    assert.equal(q[0].data.requests[0].userId, "a");
    t.reset();

    const r2 = await t.svc.runUserAction(SID, "adm", { type: "APPROVE", targetId: "a" });
    assert.equal(r2.ok, true);
    assert.deepEqual(t.calls.perms, [{ uid: "a", speaker: true }]);
    assert.ok(t.calls.user.some((c) => c.uid === "a" && c.event === "party_seated" && c.data.seat === 2));
    const snap = t.calls.room.find((c) => c.event === "party_seats").data;
    assert.equal(snap.seats.length, 12);
    assert.equal(snap.seats[1].userId, "a");
    assert.equal(snap.seats[1].timed, true);
    assert.equal(snap.seats[0].isHost, true);
});

test("admin panel actions (party_admin deadline): remove, mute, unmute; never the host", async () => {
    const t = setup();
    await t.svc.startParty(SID, HOST);
    await join(t, "a");
    await t.svc.runUserAction(SID, "a", { type: "REQUEST" });
    await t.svc.runUserAction(SID, HOST, { type: "APPROVE", targetId: "a" });
    t.reset();

    const m = await t.svc.onAdminAction("k", { streamId: SID, targetUserId: "a", action: "MUTE", adminId: "adm1" });
    assert.equal(m.ok, true);
    assert.deepEqual(t.calls.perms, [{ uid: "a", speaker: false }], "mute revokes the mic in LiveKit");
    assert.equal((await t.svc.roomView(SID, HOST)).seats[1].hostMuted, true);
    assert.equal((await t.svc.onAdminAction("k", { streamId: SID, targetUserId: "a", action: "UNMUTE" })).ok, true);
    assert.equal((await t.svc.roomView(SID, HOST)).seats[1].hostMuted, false);

    t.reset();
    const r = await t.svc.onAdminAction("k", { streamId: SID, targetUserId: "a", action: "REMOVE" });
    assert.equal(r.ok, true);
    assert.ok(t.calls.user.some((c) => c.uid === "a" && c.event === "party_unseated" && c.data.reason === "REMOVED"));
    assert.equal((await t.svc.roomView(SID, HOST)).seats[1].empty, true);

    assert.equal((await t.svc.onAdminAction("k", { streamId: SID, targetUserId: HOST, action: "REMOVE" })).ok, false, "seat 1 stays");
    assert.equal(await t.svc.onAdminAction("k", { streamId: SID, targetUserId: "a", action: "DANCE" }), null);
    assert.equal(await t.svc.onAdminAction("k", null), null);
});

test("approve of a user who already left the room drops the request", async () => {
    const t = setup();
    await t.svc.startParty(SID, HOST);
    await join(t, "a");
    await t.svc.runUserAction(SID, "a", { type: "REQUEST" });
    await t.svc.onSocketLeave(SID, "a", true);
    const r = await t.svc.runUserAction(SID, HOST, { type: "APPROVE", targetId: "a" });
    assert.equal(r.ok, false);
    assert.equal(r.code, "NOT_IN_QUEUE", "leaving the room already removed the request");
});

test("a plain user can't approve; restricted users can't request", async () => {
    const t = setup({ restricted: ["r"] });
    await t.svc.startParty(SID, HOST);
    await join(t, "a");
    await t.svc.runUserAction(SID, "a", { type: "REQUEST" });
    assert.equal((await t.svc.runUserAction(SID, "b", { type: "APPROVE", targetId: "a" })).code, "NOT_AUTHORIZED");
    assert.equal((await t.svc.runUserAction(SID, "r", { type: "REQUEST" })).code, "AUDIO_RESTRICTED");
});

test("host mute revokes publishing and schedules the 30-minute auto-unmute", async () => {
    const t = setup();
    await t.svc.startParty(SID, HOST);
    await join(t, "a");
    await t.svc.runUserAction(SID, "a", { type: "REQUEST" });
    await t.svc.runUserAction(SID, HOST, { type: "APPROVE", targetId: "a" });
    t.reset();

    await t.svc.runUserAction(SID, HOST, { type: "HOST_MUTE", targetSeat: 2, muted: true });
    assert.deepEqual(t.calls.perms, [{ uid: "a", speaker: false }]);
    assert.deepEqual(t.calls.timers, [{ kind: MUTE_TIMER, key: `${SID}:a`, at: t.now + HOST_MUTE_MS, payload: undefined }]);

    t.reset();
    t.advance(HOST_MUTE_MS);
    await t.svc.onMuteTimer(`${SID}:a`);
    assert.deepEqual(t.calls.perms, [{ uid: "a", speaker: true }]);
});

test("staff can act on a mystery user by seat number", async () => {
    const t = setup({ mystery: ["m"] });
    await t.svc.startParty(SID, HOST);
    await join(t, "m");
    await t.svc.runUserAction(SID, "m", { type: "REQUEST" });
    await t.svc.runUserAction(SID, HOST, { type: "APPROVE", targetId: "m" });
    const snap = t.calls.room.filter((c) => c.event === "party_seats").at(-1).data;
    assert.equal(snap.seats[1].userId, null, "id hidden from the room");
    assert.equal(snap.seats[1].isMystery, true);
    const r = await t.svc.runUserAction(SID, HOST, { type: "REMOVE", targetSeat: 2 });
    assert.equal(r.ok, true);
});

test("network drop keeps the seat for the grace period; reconnect cancels; expiry frees", async () => {
    const t = setup();
    await t.svc.startParty(SID, HOST);
    await join(t, "a");
    await t.svc.runUserAction(SID, "a", { type: "REQUEST" });
    await t.svc.runUserAction(SID, HOST, { type: "APPROVE", targetId: "a" });
    t.reset();

    await t.svc.onSocketLeave(SID, "a", false);
    const grace = t.calls.timers.find((c) => c.kind === GRACE_TIMER);
    assert.equal(grace.at, t.now + PARTY_SEAT_GRACE_MS);
    assert.equal(t.calls.perms.length, 0, "seat (and publishing) kept during grace");

    await join(t, "a");
    assert.ok(t.calls.cancels.some((c) => c.kind === GRACE_TIMER));
    await t.svc.onGraceTimer(`${SID}:a`, grace.payload);
    assert.equal(t.calls.perms.length, 0, "stale timer after reconnect does nothing");

    await t.svc.onSocketLeave(SID, "a", false);
    const grace2 = t.calls.timers.filter((c) => c.kind === GRACE_TIMER).at(-1);
    await t.svc.onGraceTimer(`${SID}:a`, grace2.payload);
    assert.deepEqual(t.calls.perms.at(-1), { uid: "a", speaker: false });
    assert.ok(t.calls.user.some((c) => c.event === "party_unseated" && c.data.reason === "DISCONNECTED"));
});

test("two devices: closing one doesn't free the seat; closing both on purpose does at once", async () => {
    const t = setup();
    await t.svc.startParty(SID, HOST);
    await join(t, "a");
    await join(t, "a");
    await t.svc.runUserAction(SID, "a", { type: "REQUEST" });
    await t.svc.runUserAction(SID, HOST, { type: "APPROVE", targetId: "a" });
    t.reset();
    await t.svc.onSocketLeave(SID, "a", true);
    assert.equal(t.calls.perms.length, 0);
    await t.svc.onSocketLeave(SID, "a", true);
    assert.deepEqual(t.calls.perms, [{ uid: "a", speaker: false }]);
});

test("kick frees the seat and revokes publishing", async () => {
    const t = setup();
    await t.svc.startParty(SID, HOST);
    await join(t, "a");
    await t.svc.runUserAction(SID, "a", { type: "REQUEST" });
    await t.svc.runUserAction(SID, HOST, { type: "APPROVE", targetId: "a" });
    t.reset();
    await t.svc.onKicked(SID, "a");
    assert.deepEqual(t.calls.perms, [{ uid: "a", speaker: false }]);
});

test("token role follows the seats", async () => {
    const t = setup();
    await t.svc.startParty(SID, HOST);
    await join(t, "a");
    assert.equal(await t.svc.tokenRole(SID, HOST), "HOST");
    assert.equal(await t.svc.tokenRole(SID, "a"), "LISTENER");
    await t.svc.runUserAction(SID, "a", { type: "REQUEST" });
    await t.svc.runUserAction(SID, HOST, { type: "APPROVE", targetId: "a" });
    assert.equal(await t.svc.tokenRole(SID, "a"), "SPEAKER");
    await t.svc.runUserAction(SID, HOST, { type: "HOST_MUTE", targetId: "a", muted: true });
    assert.equal(await t.svc.tokenRole(SID, "a"), "LISTENER", "host-muted users rejoin as listeners");
    assert.equal(await t.svc.tokenRole("no-room", "a"), "LISTENER");
});

test("room view: staff see the queue, everyone sees their own status", async () => {
    const t = setup();
    await t.svc.startParty(SID, HOST);
    await join(t, "a");
    await t.svc.runUserAction(SID, "a", { type: "REQUEST" });
    const hostView = await t.svc.roomView(SID, HOST);
    assert.equal(hostView.requests.length, 1);
    assert.equal(hostView.mySeat, 1);
    const aView = await t.svc.roomView(SID, "a");
    assert.equal(aView.requests, undefined);
    assert.equal(aView.myRequestPending, true);
    assert.equal(await t.svc.roomView("nope", "a"), null);
});

test("reconcile: fixes LiveKit permissions and marks vanished speakers away", async () => {
    const t = setup();
    await t.svc.startParty(SID, HOST);
    await join(t, "a");
    await join(t, "b");
    for (const u of ["a", "b"]) {
        await t.svc.runUserAction(SID, u, { type: "REQUEST" });
        await t.svc.runUserAction(SID, HOST, { type: "APPROVE", targetId: u });
    }
    // b's socket count is stale-zero and b is not in LiveKit; a is in LiveKit as a listener (missed update);
    // "x" is an unseated listener that somehow can publish.
    await t.redis.hDel(`party:conns:${SID}`, "b");
    t.reset();
    const svc2 = t.svc;
    const lk = new Map([
        [HOST, { canPublish: true, hidden: false }],
        ["a", { canPublish: false, hidden: true }],
        ["x", { canPublish: true, hidden: false }],
    ]);
    // swap the list function for this test
    const r = await createPartyServiceWithList(t, lk).reconcile(SID);
    assert.equal(r.fixed, 3);
    assert.deepEqual(t.calls.perms.sort((p, q) => p.uid.localeCompare(q.uid)), [
        { uid: "a", speaker: true },
        { uid: "x", speaker: false },
    ]);
    assert.ok(t.calls.timers.some((c) => c.kind === GRACE_TIMER && c.key === `${SID}:b`), "b is away, grace started");
    void svc2;
});

test("reconcile: a stale socket count delays away by LK_MISS_PASSES; LiveKit presence brings an away user back", async () => {
    const t = setup();
    await t.svc.startParty(SID, HOST);
    await join(t, "a"); // count 1 that never goes down (a crashed node)
    await t.svc.runUserAction(SID, "a", { type: "REQUEST" });
    await t.svc.runUserAction(SID, HOST, { type: "APPROVE", targetId: "a" });
    const lk = new Map([[HOST, { canPublish: true, hidden: false }]]);
    const svc = createPartyServiceWithList(t, lk);
    t.reset();
    for (let i = 1; i < LK_MISS_PASSES; i++) {
        await svc.reconcile(SID);
        assert.equal(t.calls.timers.length, 0, `pass ${i}: not away yet`);
    }
    await svc.reconcile(SID);
    assert.ok(t.calls.timers.some((c) => c.kind === GRACE_TIMER && c.key === `${SID}:a`), "away after the last pass");

    lk.set("a", { canPublish: true, hidden: false });
    await svc.reconcile(SID);
    assert.ok(t.calls.cancels.some((c) => c.kind === GRACE_TIMER && c.key === `${SID}:a`), "back: grace cancelled");
    assert.equal((await t.svc.roomView(SID, "a")).mySeat, 2);
});

test("shutdown disconnect only lowers the count; the seat stays", async () => {
    const t = setup();
    await t.svc.startParty(SID, HOST);
    await join(t, "a");
    await t.svc.runUserAction(SID, "a", { type: "REQUEST" });
    await t.svc.runUserAction(SID, HOST, { type: "APPROVE", targetId: "a" });
    t.reset();
    await t.svc.onSocketLeave(SID, "a", false, { countOnly: true });
    assert.equal(t.calls.timers.length, 0);
    assert.equal(t.redis.h.get(`party:conns:${SID}`).has("a"), false);
});

/** Same deps as `t`, but LiveKit lists `lk`. */
const createPartyServiceWithList = (t, lk) =>
    createPartyService({
        redis: t.redis,
        store: createPartyStore({ redis: t.redis, log: quiet }),
        accrual: fakeAccrual(t.redis, () => t.now),
        now: () => t.now,
        log: quiet,
        lookups: {
            isRoomAdmin: async () => false,
            adminIds: async () => [],
            isRestricted: async () => false,
            card: async (_s, uid) => ({ userId: uid, name: uid }),
            staffCard: async (uid) => ({ userId: uid, name: uid }),
        },
        emit: { toRoom: async () => {}, toUser: async () => {} },
        livekit: {
            setPermission: async (sid, uid, speaker) => { t.calls.perms.push({ uid, speaker }); return "ok"; },
            list: async () => lk,
        },
        timers: {
            schedule: async (kind, key, at, payload) => t.calls.timers.push({ kind, key, at, payload }),
            cancel: async (kind, key) => t.calls.cancels.push({ kind, key }),
        },
    });

test("end party clears the room and its timers", async () => {
    const t = setup();
    await t.svc.startParty(SID, HOST);
    await join(t, "a");
    await t.svc.runUserAction(SID, "a", { type: "REQUEST" });
    await t.svc.runUserAction(SID, HOST, { type: "APPROVE", targetId: "a" });
    t.reset();
    await t.svc.endParty(SID);
    assert.equal(await t.svc.isParty(SID), false);
    assert.ok(t.calls.cancels.some((c) => c.kind === GRACE_TIMER && c.key === `${SID}:a`));
    assert.equal(t.redis.m.has("party:user_seat:a"), false);
});
