import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "redis";
import { createPartyAudience, AUD_DIRTY, audBufKey, RECENT_MAX } from "./partyAudience.js";

/**
 * Batched party_audience on a real Redis (MULTI, SPOP count): PARTY_TEST_REDIS_URL with its DB
 * index replaced by 14. The other real-Redis party tests flush their DB while running in parallel.
 */
const url = process.env.PARTY_TEST_REDIS_URL && process.env.PARTY_TEST_REDIS_URL.replace(/(\/\d+)?$/, "/14");
const opts = { skip: url ? false : "PARTY_TEST_REDIS_URL not set" };
let redis;
before(async () => {
    if (!url) return;
    redis = createClient({ url });
    await redis.connect();
    const mine = [AUD_DIRTY, "stream:active:r1", "stream:active:r2", audBufKey("r1"), audBufKey("r2")];
    for (let i = 0; i < 300; i++) mine.push(audBufKey(`room${i}`));
    await redis.del(mine);
});
after(async () => { if (redis) await redis.quit(); });

test("many joins → one event per room with the count and the last 5 cards, newest first", opts, async () => {
    const sent = [];
    const aud = createPartyAudience({ redis, emit: async (sid, d) => { sent.push([sid, d]); }, log: { warn() { } } });
    for (let i = 1; i <= 8; i++) {
        await redis.sAdd("stream:active:r1", `u${i}`);
        await aud.noteJoin("r1", { userId: `u${i}`, name: `U${i}` });
    }
    await aud.noteJoin("r2", { userId: "x", name: "X" });
    await redis.sAdd("stream:active:r2", "x");
    assert.equal(await aud.flush(), 2);
    const r1 = sent.find(([sid]) => sid === "r1")[1];
    assert.equal(r1.count, 8);
    assert.equal(r1.recent.length, RECENT_MAX);
    assert.deepEqual(r1.recent.map((c) => c.userId), ["u8", "u7", "u6", "u5", "u4"]);
    assert.equal(await redis.exists(audBufKey("r1")), 0, "buffer consumed");
    assert.equal(await redis.sCard(AUD_DIRTY), 0);
    assert.equal(await aud.flush(), 0, "nothing new: no event");
});

test("a leave marks the room: next flush sends the new count with no cards", opts, async () => {
    const sent = [];
    const aud = createPartyAudience({ redis, emit: async (sid, d) => { sent.push(d); }, log: { warn() { } } });
    await redis.sRem("stream:active:r1", "u8");
    await aud.noteChange("r1");
    await aud.flush();
    assert.deepEqual(sent, [{ streamId: "r1", count: 7, recent: [] }]);
});

test("two nodes flushing at once never send a room twice", opts, async () => {
    const sent = [];
    const mk = () => createPartyAudience({ redis, emit: async (sid) => { sent.push(sid); }, log: { warn() { } } });
    const a = mk(), b = mk();
    for (let i = 0; i < 300; i++) await a.noteJoin(`room${i}`, { userId: "u" });
    await Promise.all([a.flush(), b.flush(), a.flush()]);
    assert.equal(sent.length, 300);
    assert.equal(new Set(sent).size, 300);
});
