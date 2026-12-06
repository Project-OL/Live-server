import { test } from "node:test";
import assert from "node:assert/strict";
import { validateGiftTargets, perTargetClientTxId, sendGiftToTargets, classifyGiftError, MAX_GIFT_TARGETS } from "./partyGifts.js";

const seated = ["host", "a", "b", "c"];

test("targets: 1..11 distinct seated users, never the sender", () => {
    assert.deepEqual(validateGiftTargets(["a", "b"], { senderId: "x", seated }), { ok: true, targets: ["a", "b"] });
    assert.equal(validateGiftTargets([], { senderId: "x", seated }).code, "INVALID_TARGETS");
    assert.equal(validateGiftTargets("a", { senderId: "x", seated }).code, "INVALID_TARGETS");
    assert.equal(validateGiftTargets(Array.from({ length: MAX_GIFT_TARGETS + 1 }, (_, i) => `u${i}`), { senderId: "x", seated }).code, "TOO_MANY_TARGETS");
    assert.equal(validateGiftTargets(["a", "a"], { senderId: "x", seated }).code, "DUPLICATE_TARGETS");
    assert.equal(validateGiftTargets(["a"], { senderId: "a", seated }).code, "SELF_TARGET");
    assert.equal(validateGiftTargets([{ $ne: 1 }], { senderId: "x", seated }).code, "INVALID_TARGETS");
    assert.equal(validateGiftTargets(["a"], { senderId: "x", seated: null }).code, "NOT_PARTY");
    assert.deepEqual(validateGiftTargets(["a", "zz"], { senderId: "x", seated }), { ok: false, code: "TARGET_NOT_SEATED", targets: ["zz"] });
});

test("per-receiver client ids are stable, distinct and short enough for the ledger keys", () => {
    assert.equal(perTargetClientTxId("tx1", "a"), "tx1:a");
    assert.notEqual(perTargetClientTxId("tx1", "a"), perTargetClientTxId("tx1", "b"));
    const long = "x".repeat(500);
    const id = perTargetClientTxId(long, "c4a7a1f2-0000-4000-8000-000000000000");
    assert.equal(id, perTargetClientTxId(long, "c4a7a1f2-0000-4000-8000-000000000000"));
    // gift-stream:<36>:<id>-point ≤ 200
    assert.ok(`gift-stream:${"s".repeat(36)}:${id}-point`.length <= 200);
});

test("sends in order, one ledger op each; stops at INSUFFICIENT_COINS", async () => {
    const calls = [];
    let balance = 2;
    const { results, stopped } = await sendGiftToTargets({
        targets: ["a", "b", "c"],
        clientTxId: "tx",
        sendOne: async (t, txId) => {
            calls.push([t, txId]);
            if (balance-- <= 0) throw new Error("Insufficient coins to send this gift.");
            return { transactionId: `t-${t}` };
        },
        log: { error() { } },
    });
    assert.deepEqual(calls, [["a", "tx:a"], ["b", "tx:b"], ["c", "tx:c"]]);
    assert.equal(stopped, true);
    assert.deepEqual(results.map((r) => [r.targetUserId, r.success, r.code ?? null]), [["a", true, null], ["b", true, null], ["c", false, "INSUFFICIENT_COINS"]]);

    const r2 = await sendGiftToTargets({
        targets: ["a", "b", "c"],
        clientTxId: "tx",
        sendOne: async (t) => { if (t === "a") throw new Error("Insufficient coins"); return {}; },
    });
    assert.deepEqual(r2.results.map((r) => r.code ?? "ok"), ["INSUFFICIENT_COINS", "NOT_SENT", "NOT_SENT"]);
});

test("other per-receiver failures don't stop the rest; effects failure doesn't fail the send", async () => {
    const { results } = await sendGiftToTargets({
        targets: ["a", "b"],
        clientTxId: null,
        sendOne: async (t, txId) => { assert.match(txId, /^[0-9a-f-]{36}:/); if (t === "a") throw new Error("Gift not found or is inactive."); return { ok: 1 }; },
        afterOne: async () => { throw new Error("socket down"); },
        log: { error() { } },
    });
    assert.deepEqual(results.map((r) => r.success), [false, true]);
    assert.equal(results[0].status, 400);
});

test("error mapping matches the single-target route", () => {
    assert.equal(classifyGiftError(new Error("Insufficient coins")).status, 402);
    assert.equal(classifyGiftError(new Error("Personal coins are frozen")).code, "PERSONAL_COINS_FROZEN");
    assert.equal(classifyGiftError(Object.assign(new Error("dup"), { code: "P2002" })).code, "IDEM_CONFLICT");
    assert.deepEqual(classifyGiftError(new Error("nope")), { status: 400, code: null, message: "nope" });
});
