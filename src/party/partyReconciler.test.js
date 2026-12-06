import { test } from "node:test";
import assert from "node:assert/strict";
import { reconcileParties, ORPHAN_MIN_AGE_MS } from "./partyReconciler.js";
import { PARTY_LIVE_SET } from "./partyService.js";
import { fakeRedis } from "./fakeRedis.testutil.js";

const service = (redis, states) => {
    const calls = [];
    return {
        calls,
        isParty: async (sid) => states.has(sid),
        startParty: async (sid, host) => { calls.push(["start", sid, host]); return true; },
        reconcile: async (sid) => { calls.push(["reconcile", sid]); return { fixed: 1 }; },
        endParty: async (sid) => { calls.push(["end", sid]); await redis.sRem(PARTY_LIVE_SET, sid); },
    };
};

test("reconciles live parties, re-creates lost state, ends orphans older than the go-live window", async () => {
    const redis = fakeRedis();
    const now = 10_000_000;
    const put = (sid, since) => redis.m.set(`party:state:${sid}`, JSON.stringify({ seats: [{ userId: "h", since }] }));
    put("live1", now - 1e6);
    put("orphan", now - ORPHAN_MIN_AGE_MS - 1);
    put("fresh", now - 1000); // go-live in progress: DB row not written yet
    for (const s of ["live1", "orphan", "fresh", "gone"]) await redis.sAdd(PARTY_LIVE_SET, s);

    const svc = service(redis, new Set(["live1", "orphan", "fresh"]));
    const r = await reconcileParties({
        service: svc,
        redis,
        now: () => now,
        log: { warn() {} },
        accrual: { retryFailed: async () => 0 },
        liveParties: async () => [{ streamId: "live1", userId: "h1" }, { streamId: "lost", userId: "h2" }],
    });
    assert.deepEqual(r, { reconciled: 1, recreated: 1, orphans: 2, fixed: 1, opened: 0, closed: 0, retried: 0, listeners: 0, maxListeners: 0 });
    assert.deepEqual(svc.calls.sort(), [["end", "gone"], ["end", "orphan"], ["reconcile", "live1"], ["start", "lost", "h2"]].sort());
});
