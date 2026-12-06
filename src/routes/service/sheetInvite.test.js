import { test } from "node:test";
import assert from "node:assert/strict";
import {
    recordSheetInvite,
    clearSheetInvite,
    resolveSheetInviteAccept,
    sheetInviteKey,
    SHEET_INVITE_TTL_SEC
} from "./sheetInvite.js";

const fakeRedis = () => {
    const m = new Map();
    const hashes = new Map();
    const ttl = new Map();
    const r = {
        isOpen: true,
        m,
        hashes,
        ttl,
        set: async (k, v, o) => { m.set(k, v); if (o?.EX) ttl.set(k, o.EX); return "OK"; },
        get: async (k) => (m.has(k) ? m.get(k) : null),
        del: async (k) => (m.delete(k) ? 1 : 0),
        hGet: async (k, f) => hashes.get(k)?.get(f) ?? null,
        multi: () => {
            const ops = [];
            const chain = {
                get: (k) => { ops.push(() => r.get(k)); return chain; },
                del: (k) => { ops.push(() => r.del(k)); return chain; },
                exec: async () => { const out = []; for (const op of ops) out.push(await op()); return out; },
            };
            return chain;
        },
    };
    return r;
};

test("accept without an invite or a seat is refused", async () => {
    const redis = fakeRedis();
    assert.deepEqual(await resolveSheetInviteAccept({ streamId: "s1", userId: "u1" }, redis), { action: "REJECT" });
});

test("an invite seats the user once, then is used up", async () => {
    const redis = fakeRedis();
    assert.equal(await recordSheetInvite({ streamId: "s1", userId: "u1", inviterId: "host" }, redis), true);
    assert.equal(redis.ttl.get(sheetInviteKey("s1", "u1")), SHEET_INVITE_TTL_SEC);

    assert.deepEqual(await resolveSheetInviteAccept({ streamId: "s1", userId: "u1" }, redis), { action: "SEAT", inviterId: "host" });
    assert.deepEqual(await resolveSheetInviteAccept({ streamId: "s1", userId: "u1" }, redis), { action: "REJECT" }, "second accept");
});

test("an invite is for that user in that stream only", async () => {
    const redis = fakeRedis();
    await recordSheetInvite({ streamId: "s1", userId: "u1", inviterId: "host" }, redis);
    assert.equal((await resolveSheetInviteAccept({ streamId: "s1", userId: "u2" }, redis)).action, "REJECT", "other user");
    assert.equal((await resolveSheetInviteAccept({ streamId: "s2", userId: "u1" }, redis)).action, "REJECT", "other stream");
});

test("a declined invite can't be accepted", async () => {
    const redis = fakeRedis();
    await recordSheetInvite({ streamId: "s1", userId: "u1", inviterId: "host" }, redis);
    await clearSheetInvite({ streamId: "s1", userId: "u1" }, redis);
    assert.equal((await resolveSheetInviteAccept({ streamId: "s1", userId: "u1" }, redis)).action, "REJECT");
});

test("the app's echo after an approved request keeps the seat (and its host mute)", async () => {
    const redis = fakeRedis();
    const seat = { userId: "u1", username: "A", isMuted: true, mutedByHost: true };
    redis.hashes.set("stream:sheet:s1", new Map([["u1", JSON.stringify(seat)]]));
    assert.deepEqual(await resolveSheetInviteAccept({ streamId: "s1", userId: "u1" }, redis), { action: "ALREADY_SEATED", seat });
});

test("an already-seated accept leaves a pending invite alone", async () => {
    const redis = fakeRedis();
    redis.hashes.set("stream:sheet:s1", new Map([["u1", "{}"]]));
    await recordSheetInvite({ streamId: "s1", userId: "u1", inviterId: "host" }, redis);
    assert.equal((await resolveSheetInviteAccept({ streamId: "s1", userId: "u1" }, redis)).action, "ALREADY_SEATED");
    assert.equal(redis.m.has(sheetInviteKey("s1", "u1")), true);
});

test("Redis down or missing ids: refuse (no seat without proof)", async () => {
    const redis = fakeRedis();
    redis.isOpen = false;
    assert.equal((await resolveSheetInviteAccept({ streamId: "s1", userId: "u1" }, redis)).action, "REJECT");
    assert.equal((await resolveSheetInviteAccept({ streamId: "", userId: "u1" }, fakeRedis())).action, "REJECT");
    assert.equal(await recordSheetInvite({ streamId: "s1", userId: "u1" }, redis), false);
});
