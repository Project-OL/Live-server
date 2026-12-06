import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "redis";
import { createPartyStore, userSeatKey } from "./partyStore.js";
import { seatOf } from "./partyRules.js";

/**
 * Same races as partyStore.test.js, against a real Redis (the Lua CAS itself).
 * Runs only with PARTY_TEST_REDIS_URL, e.g. `docker run -d --rm -p 6390:6379 redis:7-alpine` and
 * PARTY_TEST_REDIS_URL=redis://127.0.0.1:6390/15. The database is flushed.
 */
const url = process.env.PARTY_TEST_REDIS_URL;
const opts = { skip: url ? false : "PARTY_TEST_REDIS_URL not set" };
let redis;

before(async () => {
    if (!url) return;
    redis = createClient({ url });
    await redis.connect();
    await redis.flushDb();
});
after(async () => {
    if (redis) await redis.quit();
});

const quiet = { warn() {}, error() {} };
const hostCtx = { actorId: "host", actorRole: "HOST" };
const userCtx = (id) => ({ actorId: id, actorRole: "USER" });

test("real Redis: 200 concurrent approvals across 2 store instances fill 11 seats exactly", opts, async () => {
    // Two store objects = two Live-server nodes sharing one Redis.
    const nodeA = createPartyStore({ redis, log: quiet });
    const nodeB = createPartyStore({ redis, log: quiet });
    await nodeA.init("room", "host");
    const ids = Array.from({ length: 40 }, (_, i) => `u${i}`);
    await Promise.all(ids.map((id, i) => (i % 2 ? nodeA : nodeB).update("room", { type: "REQUEST" }, userCtx(id))));
    const s0 = await nodeA.snapshot("room");
    assert.equal(s0.queue.length, 40, "every request kept");

    const results = await Promise.all(
        ids.flatMap((id) => [nodeA, nodeB].map((n) => n.update("room", { type: "APPROVE", targetId: id }, hostCtx)))
    );
    const s = await nodeA.snapshot("room");
    const seated = s.seats.filter(Boolean).map((x) => x.userId);
    assert.equal(seated.length, 12, "host + 11 guests");
    assert.equal(new Set(seated).size, 12, "no one twice");
    assert.equal(results.filter((r) => r.ok && r.changed).length, 11);
    for (const id of seated.filter((x) => x !== "host")) {
        assert.equal(await redis.get(userSeatKey(id)), "room", `pointer for ${id}`);
    }
    assert.equal(s.queue.length, 40 - 11, "the rest still queued");
});

test("real Redis: 100 simultaneous requests from 4 nodes are all kept", opts, async () => {
    const nodes = [1, 2, 3, 4].map(() => createPartyStore({ redis, log: quiet }));
    await nodes[0].init("room3", "host3");
    const results = await Promise.all(
        Array.from({ length: 100 }, (_, i) => nodes[i % 4].update("room3", { type: "REQUEST" }, userCtx(`r${i}`)))
    );
    assert.deepEqual(results.filter((r) => !r.ok).map((r) => r.code), []);
    assert.equal((await nodes[0].snapshot("room3")).queue.length, 100);
    assert.equal(await redis.get("party:lock:room3"), null, "lock released");
});

test("real Redis: concurrent moves onto one free seat, one winner, pointers intact", opts, async () => {
    const store = createPartyStore({ redis, log: quiet });
    await store.init("room2", "host2");
    for (const id of ["a", "b", "c", "d", "e"]) {
        await store.update("room2", { type: "REQUEST" }, userCtx(id));
        await store.update("room2", { type: "APPROVE", targetId: id }, { actorId: "host2", actorRole: "HOST" });
    }
    await store.update("room2", { type: "LEAVE" }, userCtx("a")); // seat 2 free
    await Promise.all(["b", "c", "d", "e"].flatMap((id) => [1, 2, 3].map(() => store.update("room2", { type: "MOVE", seat: 2 }, userCtx(id)))));
    const s = await store.snapshot("room2");
    assert.ok(s.seats[1], "seat 2 taken");
    assert.equal(s.seats.filter(Boolean).length, 5);
    assert.equal(seatOf(s, "a"), 0);
    assert.equal(await redis.get(userSeatKey("a")), null);
});
