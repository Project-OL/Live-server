import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "redis";
import { createPartyAccrual, accrualKey, userAccrualKey } from "./partyAccrual.js";
import { createPartyState } from "./partyRules.js";

/** The accrual Lua on a real Redis (PARTY_TEST_REDIS_URL, flushed). */
const url = process.env.PARTY_TEST_REDIS_URL;
const opts = { skip: url ? false : "PARTY_TEST_REDIS_URL not set" };
let redis;
before(async () => {
    if (!url) return;
    redis = createClient({ url });
    await redis.connect();
    await redis.flushDb();
});
after(async () => { if (redis) await redis.quit(); });

test("real Redis: open → verify → racing closes write one segment, pointer cleared", opts, async () => {
    let now = Date.UTC(2026, 11, 6, 10);
    const segs = [];
    const acc = createPartyAccrual({
        redis, now: () => now, log: { warn() {}, error() {} },
        isVerifiedFemale: async () => true,
        notify: async () => { },
        dailySeconds: async () => 0,
        writeSegment: async (s) => { segs.push(s); return true; },
    });
    const state = createPartyState({ hostId: "h", now });
    state.seats[1] = { userId: "f1", since: now, selfMuted: false, hostMuted: false, hostMutedUntil: null, away: false };
    const lk = new Map([["f1", { micPublished: true, micMuted: false }]]);
    assert.equal((await acc.tick("r", state, lk)).opened, 1);
    assert.ok(await redis.get(userAccrualKey("f1")));
    now += 15_000;
    assert.equal((await acc.tick("r", state, lk)).verified, 1);
    now += 3_000;
    const gone = createPartyState({ hostId: "h", now });
    await Promise.all([
        acc.onSeatEffects("r", gone, [{ type: "UNSEATED", userId: "f1" }]),
        acc.onSeatEffects("r", gone, [{ type: "UNSEATED", userId: "f1" }]),
        acc.closeAll("r"),
    ]);
    assert.equal(segs.length, 1);
    assert.equal(segs[0].seconds, 18);
    assert.equal(await redis.get(userAccrualKey("f1")), null);
    assert.deepEqual(await redis.hGetAll(accrualKey("r")), {});
});
