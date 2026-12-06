import { test } from "node:test";
import assert from "node:assert/strict";
import { attachPartySocket, PARTY_RATE } from "./partySocket.js";

const fakeSocket = () => {
    const handlers = new Map();
    const mws = [];
    const emitted = [];
    return {
        data: {},
        emitted,
        on: (ev, fn) => handlers.set(ev, fn),
        use: (fn) => mws.push(fn),
        emit: (ev, data) => emitted.push({ ev, data }),
        /** Client sends `ev`: run middlewares, then the handler. Resolves with the ack body (or null). */
        send: (ev, payload) =>
            new Promise((resolve) => {
                const ack = (body) => resolve(body);
                const packet = [ev, payload, ack];
                let i = 0;
                const next = () => {
                    const mw = mws[i++];
                    if (mw) return mw(packet, next);
                    const h = handlers.get(ev);
                    if (!h) return resolve(null);
                    Promise.resolve(h(payload, ack)).then(() => setImmediate(() => resolve(null)));
                };
                next();
            }),
        sendNoAck: async (ev, payload) => {
            await handlers.get(ev)(payload, undefined);
        },
    };
};

const fakeService = (parties = ["p1"]) => {
    const calls = [];
    return {
        calls,
        isParty: async (sid) => parties.includes(sid),
        onSocketJoin: async (sid, uid) => calls.push(["join", sid, uid]),
        onSocketLeave: async (sid, uid, intentional, opts) => calls.push(["leave", sid, uid, intentional, opts?.countOnly ?? false]),
        runUserAction: async (sid, uid, action) => {
            calls.push(["action", sid, uid, action]);
            return { ok: true, code: undefined, seatVersion: 7 };
        },
        roomView: async (sid) => (parties.includes(sid) ? { streamId: sid, seats: [] } : null),
    };
};

const quiet = { error() {} };

test("seat events map to rule actions and ack with the result", async () => {
    const s = fakeSocket();
    const svc = fakeService();
    const party = attachPartySocket(s, "u1", { service: svc, log: quiet });
    await party.onJoin("p1");
    assert.deepEqual(await s.send("party_move_seat", { streamId: "p1", seat: 7 }), { success: true, code: null, seatVersion: 7 });
    await s.send("party_host_mute", { streamId: "p1", targetSeat: 3, muted: true });
    await s.send("party_approve", { streamId: "p1", targetUserId: 42 });
    const actions = svc.calls.filter((c) => c[0] === "action").map((c) => c[3]);
    assert.deepEqual(actions, [
        { type: "MOVE", seat: 7 },
        { type: "HOST_MUTE", muted: true, targetSeat: 3 },
        { type: "APPROVE", targetId: "42" },
    ]);
});

test("bad payloads, wrong room and missing auth are refused without touching the service", async () => {
    const s = fakeSocket();
    const svc = fakeService();
    const party = attachPartySocket(s, "u1", { service: svc, log: quiet });
    assert.equal((await s.send("party_request_seat", { streamId: "p1" })).code, "NOT_IN_ROOM");
    await party.onJoin("p1");
    assert.equal((await s.send("party_move_seat", { streamId: "p1", seat: 13 })).code, "INVALID_PAYLOAD");
    assert.equal((await s.send("party_self_mute", { streamId: "p1", muted: "yes" })).code, "INVALID_PAYLOAD");
    assert.equal((await s.send("party_remove", { streamId: "p1" })).code, "INVALID_PAYLOAD");
    assert.equal((await s.send("party_request_seat", null)).code, "INVALID_PAYLOAD");
    assert.equal(svc.calls.filter((c) => c[0] === "action").length, 0);

    const anon = fakeSocket();
    attachPartySocket(anon, null, { service: svc, log: quiet });
    assert.equal((await anon.send("party_request_seat", { streamId: "p1" })).code, "UNAUTHENTICATED");
});

test("rate limit per socket", async () => {
    const s = fakeSocket();
    const party = attachPartySocket(s, "u1", { service: fakeService(), log: quiet });
    await party.onJoin("p1");
    const codes = [];
    for (let i = 0; i < PARTY_RATE[0] + 3; i++) codes.push((await s.send("party_leave_seat", { streamId: "p1" })).code);
    assert.equal(codes.filter((c) => c === "RATE_LIMITED").length >= 3, true);
});

test("presence: one count per socket, room switch leaves the old room, shutdown only lowers the count", async () => {
    const s = fakeSocket();
    const svc = fakeService(["p1", "p2"]);
    const party = attachPartySocket(s, "u1", { service: svc, log: quiet });
    await party.onJoin("p1");
    await party.onJoin("p1"); // duplicate join_stream
    await party.onJoin("p2"); // switched without leave_stream
    await party.onJoin("video-room"); // not a party: leaves p2, no count
    await party.onJoin("p1");
    await party.onDisconnect(true);
    assert.deepEqual(svc.calls, [
        ["join", "p1", "u1"],
        ["leave", "p1", "u1", true, false],
        ["join", "p2", "u1"],
        ["leave", "p2", "u1", true, false],
        ["join", "p1", "u1"],
        ["leave", "p1", "u1", false, true],
    ]);
});

test("live audio-sheet events are blocked inside a party room only", async () => {
    const s = fakeSocket();
    let liveCalled = 0;
    s.on("request_to_join_sheet", () => { liveCalled++; });
    const party = attachPartySocket(s, "u1", { service: fakeService(), log: quiet });
    await party.onJoin("p1");
    assert.equal((await s.send("request_to_join_sheet", { streamId: "p1" })).code, "PARTY_ROOM");
    await s.send("request_to_join_sheet", { streamId: "video" });
    assert.equal(liveCalled, 1);
});

test("party_state acks the room view; refusals without an ack become party_error", async () => {
    const s = fakeSocket();
    const party = attachPartySocket(s, "u1", { service: fakeService(), log: quiet });
    const r = await s.send("party_state", { streamId: "p1" });
    assert.equal(r.success, true);
    assert.equal(r.room.streamId, "p1");
    await party.onJoin("p1");
    await s.sendNoAck("party_move_seat", { streamId: "p1", seat: 99 });
    assert.deepEqual(s.emitted, [{ ev: "party_error", data: { event: "party_move_seat", code: "INVALID_PAYLOAD" } }]);
});
