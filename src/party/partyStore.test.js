import { test } from "node:test";
import assert from "node:assert/strict";
import { createPartyStore, partyStateKey, userSeatKey, CAS_LUA, SEATED_ELSEWHERE, ROOM_GONE } from "./partyStore.js";
import { seatOf } from "./partyRules.js";

/**
 * In-memory Redis. `eval` runs CAS_LUA's semantics synchronously (atomic, like Redis); `get` yields
 * to the event loop first, so concurrent updates really interleave between read and write.
 */
const fakeRedis = () => {
    const m = new Map();
    let casCalls = 0;
    const tick = () => new Promise((r) => setImmediate(r));
    return {
        isOpen: true,
        m,
        get casCalls() { return casCalls; },
        get: async (k) => { await tick(); return m.has(k) ? m.get(k) : null; },
        set: async (k, v, o) => {
            await tick();
            if (o?.NX && m.has(k)) return null;
            m.set(k, v);
            if (o?.PX) setTimeout(() => { if (m.get(k) === v) m.delete(k); }, o.PX).unref?.();
            return "OK";
        },
        del: async (keys) => { for (const k of [].concat(keys)) m.delete(k); return 1; },
        eval: async (script, { keys, arguments: args }) => {
            if (script !== CAS_LUA) {
                // lock release: delete if the token matches
                if (m.get(keys[0]) === args[0]) m.delete(keys[0]);
                return 1;
            }
            casCalls++;
            for (let i = 0; i < keys.length; i++) {
                const exp = args[1 + 2 * i];
                const cur = m.has(keys[i]) ? m.get(keys[i]) : null;
                if (exp === "" ? cur !== null : cur !== exp) return i + 1;
            }
            for (let i = 0; i < keys.length; i++) {
                const nv = args[2 + 2 * i];
                if (nv === "") m.delete(keys[i]);
                else m.set(keys[i], nv);
            }
            return 0;
        },
    };
};

const HOST = "host";
const quiet = { warn() {}, error() {} };
const hostCtx = { actorId: HOST, actorRole: "HOST" };
const userCtx = (id) => ({ actorId: id, actorRole: "USER" });

const seat = async (store, sid, id) => {
    await store.update(sid, { type: "REQUEST" }, userCtx(id));
    return store.update(sid, { type: "APPROVE", targetId: id }, hostCtx);
};

test("init creates the room once, with the host's seat pointer", async () => {
    const redis = fakeRedis();
    const store = createPartyStore({ redis, log: quiet });
    assert.equal(await store.init("r1", HOST), true);
    assert.equal(await store.init("r1", HOST), false);
    assert.equal(redis.m.get(userSeatKey(HOST)), "r1");
    assert.equal(seatOf(await store.snapshot("r1"), HOST), 1);
});

test("seating sets the user's pointer, leaving clears it", async () => {
    const redis = fakeRedis();
    const store = createPartyStore({ redis, log: quiet });
    await store.init("r1", HOST);
    const r = await seat(store, "r1", "a");
    assert.equal(r.ok, true);
    assert.equal(redis.m.get(userSeatKey("a")), "r1");
    await store.update("r1", { type: "MOVE", seat: 9 }, userCtx("a"));
    assert.equal(redis.m.get(userSeatKey("a")), "r1", "a move keeps it");
    await store.update("r1", { type: "LEAVE" }, userCtx("a"));
    assert.equal(redis.m.has(userSeatKey("a")), false);
});

test("one seat per user across parties; a stale pointer does not block", async () => {
    const redis = fakeRedis();
    const store = createPartyStore({ redis, log: quiet });
    await store.init("r1", HOST);
    await store.init("r2", "host2");
    assert.equal((await seat(store, "r1", "a")).ok, true);

    await store.update("r2", { type: "REQUEST" }, userCtx("a"));
    const r = await store.update("r2", { type: "APPROVE", targetId: "a" }, { actorId: "host2", actorRole: "HOST" });
    assert.equal(r.code, SEATED_ELSEWHERE);

    // r1 vanishes without cleanup (admin stop): the pointer is stale and is overwritten.
    redis.m.delete(partyStateKey("r1"));
    const r2 = await store.update("r2", { type: "APPROVE", targetId: "a" }, { actorId: "host2", actorRole: "HOST" });
    assert.equal(r2.ok, true);
    assert.equal(redis.m.get(userSeatKey("a")), "r2");
});

test("50 seated users race for one free seat: exactly one gets it", async () => {
    const redis = fakeRedis();
    const store = createPartyStore({ redis, log: quiet });
    await store.init("r1", HOST);
    for (const id of ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"]) await seat(store, "r1", id); // seats 2..11
    // Free seat 2, then everyone on seats 3..11 tries to move there at once, several times over.
    await store.update("r1", { type: "LEAVE" }, userCtx("a"));
    const racers = ["b", "c", "d", "e", "f", "g", "h", "i", "j"];
    const results = await Promise.all(
        Array.from({ length: 50 }, (_, k) => store.update("r1", { type: "MOVE", seat: 2 }, userCtx(racers[k % racers.length])))
    );
    const winners = new Set(results.filter((r) => r.ok && r.changed).map((r) => r.effects[0].userId));
    assert.equal(winners.size, 1, "one user moved");
    const state = await store.snapshot("r1");
    assert.equal(state.seats.filter(Boolean).length, 10, "nobody lost or duplicated");
    assert.equal(new Set(state.seats.filter(Boolean).map((s) => s.userId)).size, 10);
});

test("two admins approving at once give two different seats", async () => {
    const redis = fakeRedis();
    const store = createPartyStore({ redis, log: quiet });
    await store.init("r1", HOST);
    await store.update("r1", { type: "REQUEST" }, userCtx("x"));
    await store.update("r1", { type: "REQUEST" }, userCtx("y"));
    const [rx, ry] = await Promise.all([
        store.update("r1", { type: "APPROVE", targetId: "x" }, { actorId: "adm1", actorRole: "ADMIN" }),
        store.update("r1", { type: "APPROVE", targetId: "y" }, { actorId: "adm2", actorRole: "ADMIN" }),
    ]);
    assert.equal(rx.ok && ry.ok, true);
    const s = await store.snapshot("r1");
    assert.deepEqual([seatOf(s, "x"), seatOf(s, "y")].sort(), [2, 3]);
});

test("approve and leave racing never leave a ghost", async () => {
    const redis = fakeRedis();
    const store = createPartyStore({ redis, log: quiet });
    await store.init("r1", HOST);
    await store.update("r1", { type: "REQUEST" }, userCtx("a"));
    await Promise.all([
        store.update("r1", { type: "APPROVE", targetId: "a" }, hostCtx),
        store.update("r1", { type: "LEAVE_ROOM", targetId: "a" }, { actorRole: "SYSTEM" }),
    ]);
    const s = await store.snapshot("r1");
    const seated = seatOf(s, "a");
    // Either order is fine, but pointer and state must agree.
    assert.equal(redis.m.get(userSeatKey("a")) === "r1", seated > 0);
    assert.equal(s.queue.length, 0);
});

test("a missing room answers ROOM_GONE; destroy clears state and pointers", async () => {
    const redis = fakeRedis();
    const store = createPartyStore({ redis, log: quiet });
    assert.equal((await store.update("nope", { type: "REQUEST" }, userCtx("a"))).code, ROOM_GONE);

    await store.init("r1", HOST);
    await seat(store, "r1", "a");
    redis.m.set(userSeatKey("b"), "other-room"); // someone else's pointer is left alone
    await store.destroy("r1");
    assert.equal(redis.m.has(partyStateKey("r1")), false);
    assert.equal(redis.m.has(userSeatKey("a")), false);
    assert.equal(redis.m.has(userSeatKey(HOST)), false);
    assert.equal(redis.m.get(userSeatKey("b")), "other-room");
});

test("100 simultaneous requests are all kept (contention queues behind the room lock)", async () => {
    const redis = fakeRedis();
    const store = createPartyStore({ redis, log: quiet });
    await store.init("r1", HOST);
    const results = await Promise.all(
        Array.from({ length: 100 }, (_, i) => store.update("r1", { type: "REQUEST" }, userCtx(`u${i}`)))
    );
    assert.equal(results.filter((r) => !r.ok).length, 0);
    assert.equal((await store.snapshot("r1")).queue.length, 100);
    assert.equal(redis.m.has("party:lock:r1"), false, "lock released");
});

test("refused actions don't write", async () => {
    const redis = fakeRedis();
    const store = createPartyStore({ redis, log: quiet });
    await store.init("r1", HOST);
    const before = redis.casCalls;
    const r = await store.update("r1", { type: "MOVE", seat: 5 }, userCtx("listener"));
    assert.equal(r.ok, false);
    assert.equal(redis.casCalls, before);
});
