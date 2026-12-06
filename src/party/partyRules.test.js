import { test } from "node:test";
import assert from "node:assert/strict";
import {
    applySeatAction,
    createPartyState,
    lowestFreeSeat,
    seatOf,
    mayPublish,
    SEAT_CODES as C,
    QUEUE_MAX,
    INVITE_TTL_MS,
    HOST_MUTE_MS,
    PARTY_SEAT_COUNT,
} from "./partyRules.js";

const T0 = 1_000_000;
const HOST = "host";
const host = { actorId: HOST, actorRole: "HOST", now: T0 };
const user = (id, extra = {}) => ({ actorId: id, actorRole: "USER", now: T0, ...extra });
const admin = (id, extra = {}) => ({ actorId: id, actorRole: "ADMIN", now: T0, ...extra });
const sys = (extra = {}) => ({ actorId: null, actorRole: "SYSTEM", now: T0, ...extra });

const ok = (r) => {
    assert.equal(r.ok, true, `expected ok, got ${r.code}`);
    return r.state;
};
const no = (r, code) => assert.equal(r.code, code);

/** Request + approve `ids` in order. */
const seatAll = (state, ids) => {
    let s = state;
    for (const id of ids) {
        s = ok(applySeatAction(s, { type: "REQUEST" }, user(id)));
        s = ok(applySeatAction(s, { type: "APPROVE", targetId: id }, host));
    }
    return s;
};

test("a new party has the host on seat 1 and 11 free seats", () => {
    const s = createPartyState({ hostId: HOST, now: T0 });
    assert.equal(s.seats.length, PARTY_SEAT_COUNT);
    assert.equal(seatOf(s, HOST), 1);
    assert.equal(lowestFreeSeat(s), 2);
});

test("no seat without approval: request queues, approve seats on the lowest free seat", () => {
    let s = createPartyState({ hostId: HOST, now: T0 });
    s = ok(applySeatAction(s, { type: "REQUEST" }, user("a")));
    assert.equal(seatOf(s, "a"), 0, "a request alone gives no seat");
    assert.deepEqual(s.queue.map((q) => q.userId), ["a"]);

    const r = applySeatAction(s, { type: "APPROVE", targetId: "a" }, host);
    s = ok(r);
    assert.equal(seatOf(s, "a"), 2, "lowest free seat (a timed seat)");
    assert.equal(s.queue.length, 0);
    assert.deepEqual(r.effects, [{ type: "SEATED", userId: "a", seat: 2, via: "APPROVE" }]);

    s = seatAll(s, ["b", "c", "d"]);
    assert.deepEqual(["b", "c", "d"].map((u) => seatOf(s, u)), [3, 4, 5]);
});

test("plain users can't approve, reject, invite, remove or mute", () => {
    let s = createPartyState({ hostId: HOST, now: T0 });
    s = ok(applySeatAction(s, { type: "REQUEST" }, user("a")));
    s = seatAll(s, ["b"]);
    for (const action of [
        { type: "APPROVE", targetId: "a" },
        { type: "REJECT", targetId: "a" },
        { type: "INVITE", targetId: "z" },
        { type: "REMOVE", targetId: "b" },
        { type: "HOST_MUTE", targetId: "b", muted: true },
    ]) {
        no(applySeatAction(s, action, user("x")), C.NOT_AUTHORIZED);
    }
});

test("room admins approve like the host, but only the host acts on another admin", () => {
    let s = createPartyState({ hostId: HOST, now: T0 });
    s = ok(applySeatAction(s, { type: "REQUEST" }, user("a")));
    s = ok(applySeatAction(s, { type: "APPROVE", targetId: "a" }, admin("adm")));
    assert.equal(seatOf(s, "a"), 2);

    s = ok(applySeatAction(s, { type: "REQUEST" }, user("adm2", { actorIsAdmin: true })));
    no(applySeatAction(s, { type: "APPROVE", targetId: "adm2" }, admin("adm", { targetIsAdmin: true })), C.NOT_AUTHORIZED);
    s = ok(applySeatAction(s, { type: "APPROVE", targetId: "adm2" }, { ...host, targetIsAdmin: true }));
    no(applySeatAction(s, { type: "REMOVE", targetId: "adm2" }, admin("adm", { targetIsAdmin: true })), C.NOT_AUTHORIZED);
    no(applySeatAction(s, { type: "HOST_MUTE", targetId: HOST, muted: true }, admin("adm")), C.NOT_AUTHORIZED);
});

test("approve when every seat is taken: NO_FREE_SEAT and the request stays queued", () => {
    let s = createPartyState({ hostId: HOST, now: T0 });
    s = seatAll(s, ["u2", "u3", "u4", "u5", "u6", "u7", "u8", "u9", "u10", "u11", "u12"]);
    assert.equal(lowestFreeSeat(s), 0);
    s = ok(applySeatAction(s, { type: "REQUEST" }, user("late")));
    const r = applySeatAction(s, { type: "APPROVE", targetId: "late" }, host);
    no(r, C.NO_FREE_SEAT);
    assert.equal(r.changed, false);
    assert.deepEqual(s.queue.map((q) => q.userId), ["late"]);
});

test("approve of someone who left or is restricted drops the request (saved) and refuses", () => {
    let s = createPartyState({ hostId: HOST, now: T0 });
    s = ok(applySeatAction(s, { type: "REQUEST" }, user("a")));
    const r = applySeatAction(s, { type: "APPROVE", targetId: "a" }, { ...host, targetPresent: false });
    no(r, C.TARGET_LEFT);
    assert.equal(r.changed, true);
    assert.equal(r.state.queue.length, 0);

    s = ok(applySeatAction(s, { type: "REQUEST" }, user("b")));
    no(applySeatAction(s, { type: "APPROVE", targetId: "b" }, { ...host, restricted: true }), C.AUDIO_RESTRICTED);
    no(applySeatAction(s, { type: "APPROVE", targetId: "nobody" }, host), C.NOT_IN_QUEUE);
});

test("requests: once per user, not while seated, not when restricted, capped", () => {
    let s = createPartyState({ hostId: HOST, now: T0 });
    s = ok(applySeatAction(s, { type: "REQUEST" }, user("a")));
    const again = applySeatAction(s, { type: "REQUEST" }, user("a"));
    assert.equal(again.ok, true);
    assert.equal(again.changed, false, "duplicate request is a no-op");
    no(applySeatAction(s, { type: "REQUEST" }, user(HOST)), C.ALREADY_SEATED);
    no(applySeatAction(s, { type: "REQUEST" }, user("r", { restricted: true })), C.AUDIO_RESTRICTED);

    for (let i = 0; i < QUEUE_MAX - 1; i++) s = ok(applySeatAction(s, { type: "REQUEST" }, user(`q${i}`)));
    no(applySeatAction(s, { type: "REQUEST" }, user("over")), C.QUEUE_FULL);

    s = ok(applySeatAction(s, { type: "CANCEL_REQUEST" }, user("a")));
    assert.equal(s.queue.some((q) => q.userId === "a"), false);
});

test("reject removes the request and tells the user", () => {
    let s = createPartyState({ hostId: HOST, now: T0 });
    s = ok(applySeatAction(s, { type: "REQUEST" }, user("a")));
    const r = applySeatAction(s, { type: "REJECT", targetId: "a" }, host);
    s = ok(r);
    assert.equal(s.queue.length, 0);
    assert.ok(r.effects.some((e) => e.type === "REQUEST_REJECTED" && e.userId === "a"));
});

test("invites: only an invited user can accept, once, before it expires", () => {
    let s = createPartyState({ hostId: HOST, now: T0 });
    no(applySeatAction(s, { type: "ACCEPT_INVITE" }, user("a")), C.NO_INVITE);

    s = ok(applySeatAction(s, { type: "INVITE", targetId: "a" }, host));
    no(applySeatAction(s, { type: "ACCEPT_INVITE" }, user("b")), C.NO_INVITE);
    no(applySeatAction(s, { type: "ACCEPT_INVITE" }, user("a", { now: T0 + INVITE_TTL_MS + 1 })), C.NO_INVITE);

    s = ok(applySeatAction(s, { type: "ACCEPT_INVITE" }, user("a", { now: T0 + 1000 })));
    assert.equal(seatOf(s, "a"), 2);
    no(applySeatAction(s, { type: "ACCEPT_INVITE" }, user("a")), C.ALREADY_SEATED);

    s = ok(applySeatAction(s, { type: "INVITE", targetId: "b" }, host));
    s = ok(applySeatAction(s, { type: "DECLINE_INVITE" }, user("b")));
    no(applySeatAction(s, { type: "ACCEPT_INVITE" }, user("b")), C.NO_INVITE);
});

test("an invite also clears that user's pending request when accepted", () => {
    let s = createPartyState({ hostId: HOST, now: T0 });
    s = ok(applySeatAction(s, { type: "REQUEST" }, user("a")));
    s = ok(applySeatAction(s, { type: "INVITE", targetId: "a" }, host));
    s = ok(applySeatAction(s, { type: "ACCEPT_INVITE" }, user("a")));
    assert.equal(s.queue.length, 0);
});

test("seated users move to any free seat without approval; the old seat frees up", () => {
    let s = createPartyState({ hostId: HOST, now: T0 });
    s = seatAll(s, ["a", "b", "c", "d", "e"]); // seats 2..6
    const r = applySeatAction(s, { type: "MOVE", seat: 8 }, user("a", { now: T0 + 5 }));
    s = ok(r);
    assert.equal(seatOf(s, "a"), 8);
    assert.equal(s.seats[1], null, "timed seat 2 is free again");
    assert.deepEqual(r.effects, [{ type: "MOVED", userId: "a", from: 2, to: 8 }]);

    // Someone already seated takes the freed timed seat; a listener can't.
    s = ok(applySeatAction(s, { type: "MOVE", seat: 2 }, user("e")));
    assert.equal(seatOf(s, "e"), 2);
    no(applySeatAction(s, { type: "MOVE", seat: 6 }, user("listener")), C.NOT_SEATED);

    no(applySeatAction(s, { type: "MOVE", seat: 3 }, user("a")), C.SEAT_TAKEN);
    no(applySeatAction(s, { type: "MOVE", seat: 1 }, user("a")), C.SEAT_RESERVED);
    no(applySeatAction(s, { type: "MOVE", seat: 13 }, user("a")), C.INVALID_SEAT);
    no(applySeatAction(s, { type: "MOVE", seat: 9 }, user(HOST)), C.SEAT_RESERVED, "host stays on seat 1");
});

test("a move keeps the user's mute flags", () => {
    let s = createPartyState({ hostId: HOST, now: T0 });
    s = seatAll(s, ["a"]);
    s = ok(applySeatAction(s, { type: "HOST_MUTE", targetId: "a", muted: true }, host));
    s = ok(applySeatAction(s, { type: "MOVE", seat: 7 }, user("a")));
    assert.equal(s.seats[6].hostMuted, true);
});

test("leave and remove free the seat; the host seat can't be left or removed", () => {
    let s = createPartyState({ hostId: HOST, now: T0 });
    s = seatAll(s, ["a", "b"]);
    s = ok(applySeatAction(s, { type: "LEAVE" }, user("a")));
    assert.equal(seatOf(s, "a"), 0);
    s = ok(applySeatAction(s, { type: "REMOVE", targetId: "b" }, host));
    assert.equal(seatOf(s, "b"), 0);
    no(applySeatAction(s, { type: "LEAVE" }, user(HOST)), C.SEAT_RESERVED);
    no(applySeatAction(s, { type: "REMOVE", targetId: HOST }, host), C.SEAT_RESERVED);
});

test("host mute: blocks self-unmute and publishing for 30 minutes", () => {
    let s = createPartyState({ hostId: HOST, now: T0 });
    s = seatAll(s, ["a"]);
    assert.equal(mayPublish(s, "a"), true);
    s = ok(applySeatAction(s, { type: "HOST_MUTE", targetId: "a", muted: true }, host));
    assert.equal(mayPublish(s, "a"), false);
    no(applySeatAction(s, { type: "SELF_MUTE", muted: false }, user("a", { now: T0 + 60_000 })), C.HOST_MUTED);

    // After 30 min, the user's own unmute lifts it.
    s = ok(applySeatAction(s, { type: "SELF_MUTE", muted: false }, user("a", { now: T0 + HOST_MUTE_MS })));
    assert.equal(s.seats[1].hostMuted, false);
    assert.equal(mayPublish(s, "a"), true);
});

test("host mute expiry timer lifts it only once it is due", () => {
    let s = createPartyState({ hostId: HOST, now: T0 });
    s = seatAll(s, ["a"]);
    s = ok(applySeatAction(s, { type: "HOST_MUTE", targetId: "a", muted: true }, host));
    assert.equal(applySeatAction(s, { type: "HOST_MUTE_EXPIRE", targetId: "a" }, sys({ now: T0 + 1000 })).changed, false);
    s = ok(applySeatAction(s, { type: "HOST_MUTE_EXPIRE", targetId: "a" }, sys({ now: T0 + HOST_MUTE_MS })));
    assert.equal(s.seats[1].hostMuted, false);
});

test("restricted users can't unmute (self or by host)", () => {
    let s = createPartyState({ hostId: HOST, now: T0 });
    s = seatAll(s, ["a"]);
    s = ok(applySeatAction(s, { type: "SELF_MUTE", muted: true }, user("a")));
    no(applySeatAction(s, { type: "SELF_MUTE", muted: false }, user("a", { restricted: true })), C.AUDIO_RESTRICTED);
    s = ok(applySeatAction(s, { type: "HOST_MUTE", targetId: "a", muted: true }, host));
    no(applySeatAction(s, { type: "HOST_MUTE", targetId: "a", muted: false }, { ...host, restricted: true }), C.AUDIO_RESTRICTED);
});

test("disconnect grace: away keeps the seat; expiry frees it only for the same away period", () => {
    let s = createPartyState({ hostId: HOST, now: T0 });
    s = seatAll(s, ["a"]);
    s = ok(applySeatAction(s, { type: "AWAY", targetId: "a" }, sys({ now: T0 + 10 })));
    assert.equal(seatOf(s, "a"), 2);

    // Came back and dropped again: the first timer must not free the seat.
    s = ok(applySeatAction(s, { type: "BACK", targetId: "a" }, sys({ now: T0 + 20 })));
    s = ok(applySeatAction(s, { type: "AWAY", targetId: "a" }, sys({ now: T0 + 30 })));
    assert.equal(applySeatAction(s, { type: "GRACE_EXPIRE", targetId: "a", awaySince: T0 + 10 }, sys()).changed, false);

    const r = applySeatAction(s, { type: "GRACE_EXPIRE", targetId: "a", awaySince: T0 + 30 }, sys());
    s = ok(r);
    assert.equal(seatOf(s, "a"), 0);
    assert.equal(r.effects[0].reason, "DISCONNECTED");
});

test("leaving the room or being kicked clears seat, request and invite", () => {
    let s = createPartyState({ hostId: HOST, now: T0 });
    s = seatAll(s, ["a"]);
    s = ok(applySeatAction(s, { type: "REQUEST" }, user("b")));
    s = ok(applySeatAction(s, { type: "INVITE", targetId: "c" }, host));
    s = ok(applySeatAction(s, { type: "KICKED", targetId: "a" }, sys()));
    s = ok(applySeatAction(s, { type: "LEAVE_ROOM", targetId: "b" }, sys()));
    s = ok(applySeatAction(s, { type: "LEAVE_ROOM", targetId: "c" }, sys()));
    assert.equal(seatOf(s, "a"), 0);
    assert.equal(s.queue.length, 0);
    assert.deepEqual(s.invites, {});
    assert.equal(applySeatAction(s, { type: "LEAVE_ROOM", targetId: "nobody" }, sys()).changed, false);
});

test("apply never mutates its input and bumps the version on change", () => {
    const s0 = createPartyState({ hostId: HOST, now: T0 });
    const frozen = JSON.stringify(s0);
    const s1 = ok(applySeatAction(s0, { type: "REQUEST" }, user("a")));
    assert.equal(JSON.stringify(s0), frozen);
    assert.equal(s1.v, s0.v + 1);
    no(applySeatAction(s0, { type: "NOPE" }, host), C.INVALID_ACTION);
});
