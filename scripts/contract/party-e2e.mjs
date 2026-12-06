#!/usr/bin/env node
/**
 * Party rooms end-to-end check against STAGING (never production), with the QA accounts.
 *
 *   node scripts/contract/party-e2e.mjs
 *
 * Drives the real flow: go-live PARTY → list → join → seat request / approve / move / mute / leave /
 * reject → room admin approves → network-drop grace → kick → end. Checks REST shapes, socket events,
 * acks and the LiveKit grants inside the issued tokens (listener hidden + no publish, speaker mic-only).
 * Needs PARTY_ROOMS_ENABLED=true on staging Live-server.
 *
 * Env: CONTRACT_LIVE_BASE, CONTRACT_API_BASE, CONTRACT_PASSWORD, PARTY_E2E_USERS (4 public ids:
 * host,viewer,admin,extra), PARTY_E2E_SKIP_GRACE=1 to skip the 35 s grace wait,
 * PARTY_E2E_FEMALE (public id of a face-verified female) for the timed-seat accrual checks (~2.5 min).
 */
import fs from "fs";
import os from "os";
import path from "path";
import { createRequire } from "module";
import { pathToFileURL } from "url";

const require = createRequire(import.meta.url);
const { io } = require("socket.io-client");

/**
 * Optional real-LiveKit checks: PARTY_E2E_NODE_MODULES = a folder with @livekit/rtc-node installed
 * (kept out of this repo: native binary). Without it, the host never reaches LiveKit and the ghost
 * sweep ends the room after ~20 s, so the grace check is skipped.
 */
const LK_URL = process.env.PARTY_E2E_LIVEKIT_URL || "wss://stream.offoolive.com";
let rtc = null;
if (process.env.PARTY_E2E_NODE_MODULES) {
    const req = createRequire(path.join(process.env.PARTY_E2E_NODE_MODULES, "package.json"));
    rtc = await import(pathToFileURL(req.resolve("@livekit/rtc-node")).href);
}

/** Join LiveKit; `mic()` tries to publish a microphone track (resolves true/false). */
const lkJoin = async (token) => {
    const room = new rtc.Room();
    await room.connect(LK_URL, token, { autoSubscribe: false, dynacast: false });
    room.mic = async () => {
        try {
            const source = new rtc.AudioSource(48000, 1);
            const track = rtc.LocalAudioTrack.createAudioTrack("mic", source);
            const opts = new rtc.TrackPublishOptions();
            opts.source = rtc.TrackSource.SOURCE_MICROPHONE;
            await Promise.race([
                room.localParticipant.publishTrack(track, opts),
                new Promise((_, rej) => setTimeout(() => rej(new Error("publish timeout")), 8000)),
            ]);
            room.micTimer = setInterval(() => source.captureFrame(new rtc.AudioFrame(new Int16Array(480), 48000, 1, 480)).catch(() => {}), 10);
            return true;
        } catch {
            return false;
        }
    };
    room.leave = async () => { clearInterval(room.micTimer); await room.disconnect().catch(() => {}); };
    return room;
};
const sees = (room, identity) => [...room.remoteParticipants.values()].some((p) => p.identity === identity);

const LIVE = process.env.CONTRACT_LIVE_BASE || "https://live-staging.offoolive.com";
const API = process.env.CONTRACT_API_BASE || "https://api-staging.offoolive.com/api/v1";
const PASSWORD = process.env.CONTRACT_PASSWORD || "ValidPass1!";
const [HOST_ID, VIEWER_ID, ADMIN_ID, EXTRA_ID] = (process.env.PARTY_E2E_USERS || "34216594,34216589,34216697,34216698").split(",");
/** Public id of a face-verified female QA user (Normal Host eligible): enables the accrual checks. */
const FEMALE_ID = process.env.PARTY_E2E_FEMALE || "";
/**
 * Optional admin-panel check (needs FEMALE_ID): a command run as `<hook> <streamId> <userId> <ACTION...>` that
 * calls the ol-node-rest admin party endpoints and prints one `RESULT {json}` line, e.g.
 * `ssh ol-stag-new node /home/ec2-user/ol-node/_party-admin-e2e.js` (a helper that mints a temp admin session on the box).
 */
const ADMIN_HOOK = process.env.PARTY_E2E_ADMIN_HOOK || "";
const adminHook = async (...args) => {
    const { exec } = await import("child_process");
    const out = await new Promise((res) => exec(`${ADMIN_HOOK} ${args.join(" ")}`, { timeout: 90_000 }, (err, stdout) => res(String(stdout || ""))));
    const line = out.split("\n").find((l) => l.startsWith("RESULT "));
    return line ? JSON.parse(line.slice(7)) : { error: out.slice(-300) };
};

const PROD_HOSTS = new Set(["live.offoolive.com", "api.offoolive.com", "offoolive.com"]);
if ([LIVE, API].some((u) => PROD_HOSTS.has(new URL(u).hostname))) {
    console.error("Refusing to run against production.");
    process.exit(2);
}

let failures = 0;
let passes = 0;
const check = (name, cond, extra = "") => {
    if (cond) {
        passes++;
        console.log(`  ok   ${name}`);
    } else {
        failures++;
        console.log(`  FAIL ${name} ${extra}`);
    }
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** The e2e is a party-capable client (release gate, partyClient.js) unless `oldApp` is set. */
const http = async (method, url, { token, body, oldApp = false } = {}) => {
    const res = await fetch(url, {
        method,
        headers: {
            "content-type": "application/json",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            ...(oldApp ? { "x-app-version": "1.0.0+19" } : { "x-client-features": "party" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20000),
    });
    let json = null;
    try { json = await res.json(); } catch {}
    return { status: res.status, json };
};

const TOKEN_CACHE = path.join(os.tmpdir(), "live-server-contract-tokens.json");
const readCache = () => { try { return JSON.parse(fs.readFileSync(TOKEN_CACHE, "utf8")); } catch { return {}; } };
const payload = (t) => JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString());

const login = async (publicId) => {
    const key = `${API}|${publicId}`;
    const cached = readCache()[key];
    if (cached && payload(cached).exp * 1000 > Date.now() + 5 * 60 * 1000) return { token: cached, userId: payload(cached).userId };
    const r = await http("POST", `${API}/auth/login/password`, {
        body: { provider: "publicId", identifier: publicId, password: PASSWORD, deviceName: "party-e2e", deviceId: `party-e2e-${publicId}` },
    });
    const token = r.json?.data?.accessToken ?? r.json?.accessToken;
    if (!token) throw new Error(`login failed for ${publicId}: HTTP ${r.status}`);
    try { fs.writeFileSync(TOKEN_CACHE, JSON.stringify({ ...readCache(), [key]: token }), { mode: 0o600 }); } catch {}
    return { token, userId: payload(token).userId };
};

/** Socket with an event log; `next(event, pred)` waits for a matching event. */
const connect = (u) =>
    new Promise((resolve, reject) => {
        const s = io(LIVE, { transports: ["websocket"], auth: { token: u.token, userId: u.userId }, query: { userId: u.userId, features: "party" }, reconnection: false });
        s.log = [];
        s.waiters = [];
        s.onAny((event, data) => {
            s.log.push({ event, data });
            s.waiters = s.waiters.filter((w) => (w.event === event && w.pred(data) ? (w.resolve(data), false) : true));
        });
        s.next = (event, pred = () => true, ms = 6000) => {
            const seen = s.log.find((e) => e.event === event && pred(e.data) && !e.used);
            if (seen) { seen.used = true; return Promise.resolve(seen.data); }
            return new Promise((res) => {
                const w = { event, pred, resolve: res };
                s.waiters.push(w);
                setTimeout(() => { s.waiters = s.waiters.filter((x) => x !== w); res(null); }, ms);
            });
        };
        s.ack = (event, data) => s.timeout(8000).emitWithAck(event, data).catch((e) => ({ success: false, code: `NO_ACK:${e.message}` }));
        s.once("connect", () => resolve(s));
        s.once("connect_error", reject);
    });

const grants = (lkToken) => payload(lkToken).video || {};
const isListener = (g) => g.canPublish === false && g.hidden === true;
const isSpeaker = (g) => g.canPublish === true && !g.hidden && JSON.stringify(g.canPublishSources || []).toLowerCase().includes("microphone");

const run = async () => {
    const [H, V, A, X] = await Promise.all([HOST_ID, VIEWER_ID, ADMIN_ID, EXTRA_ID].map(login));
    console.log("party e2e on", LIVE);

    // ---- go live ----
    const gl = await http("POST", `${LIVE}/api/live-stream/go-live`, { token: H.token, body: { title: "Party e2e", heading: "e2e", roomType: "PARTY" } });
    check("go-live PARTY 201", gl.status === 201, JSON.stringify(gl.json)?.slice(0, 200));
    if (gl.status !== 201) return;
    const sid = gl.json.data.streamId;
    check("data.roomType PARTY, seatCount 12", gl.json.data.roomType === "PARTY" && gl.json.data.seatCount === 12);
    check("host on seat 1", gl.json.party?.seats?.[0]?.isHost === true && gl.json.party.seats[0].userId === H.userId);
    check("host token is mic-only speaker", isSpeaker(grants(gl.json.token)), JSON.stringify(grants(gl.json.token)));
    const rooms = [];
    let hostRoom = null;
    if (rtc) {
        hostRoom = await lkJoin(gl.json.token);
        rooms.push(hostRoom);
        check("host publishes a mic in LiveKit", await hostRoom.mic());
    }

    try {
        // ---- list ----
        const lp = await http("GET", `${LIVE}/api/live-stream/list?roomType=PARTY&country=global&limit=50`, { token: V.token });
        check("party list has the room", (lp.json?.data || []).some((s) => s.streamId === sid));
        const lv = await http("GET", `${LIVE}/api/live-stream/list?country=global&limit=100`, { token: V.token });
        check("default list hides party rooms", lv.status === 200 && !(lv.json?.data || []).some((s) => s.streamId === sid));

        // ---- join ----
        const jold = await http("POST", `${LIVE}/api/live-stream/join/${sid}`, { token: V.token, body: {}, oldApp: true });
        check("app build without a party screen gets 426 APP_UPDATE_REQUIRED", jold.status === 426 && jold.json?.code === "APP_UPDATE_REQUIRED" && Boolean(jold.json?.message), `${jold.status} ${JSON.stringify(jold.json)?.slice(0, 160)}`);
        const jv = await http("POST", `${LIVE}/api/live-stream/join/${sid}`, { token: V.token, body: {} });
        check("viewer join 200 webrtc", jv.status === 200 && jv.json.mode === "webrtc", `${jv.status} ${jv.json?.message || ""}`);
        check("viewer token is hidden listener", isListener(grants(jv.json.token)), JSON.stringify(grants(jv.json.token)));
        check("join returns party view (12 seats, not seated)", jv.json.party?.seats?.length === 12 && jv.json.party.mySeat === null);
        const ja = await http("POST", `${LIVE}/api/live-stream/join/${sid}`, { token: A.token, body: {} });
        const jx = await http("POST", `${LIVE}/api/live-stream/join/${sid}`, { token: X.token, body: {} });
        check("admin + extra join", ja.status === 200 && jx.status === 200);

        check("join carries audienceCount (party)", typeof jv.json.audienceCount === "number" && jv.json.viewers.length <= 50, JSON.stringify({ c: jv.json.audienceCount, n: jv.json.viewers?.length }));

        const sh = await connect(H), sv = await connect(V), sa = await connect(A), sx = await connect(X);
        for (const s of [sh, sv, sa, sx]) s.emit("join_stream", { streamId: sid });
        await wait(1500);

        // ---- batched audience (phase 3) ----
        const pa = await sh.next("party_audience", (d) => d.streamId === sid && d.recent?.length > 0, 6000);
        check("host gets one batched party_audience with recent joins", Boolean(pa) && pa.count >= 3 && pa.recent.length <= 5, JSON.stringify(pa)?.slice(0, 300));
        check("no per-listener user_joined in a party room", !sh.log.some((e) => e.event === "user_joined"));
        const au = await http("GET", `${LIVE}/api/live-stream/${sid}/audience?limit=1`, { token: V.token });
        check("audience page 1 of N", au.status === 200 && au.json.viewers?.length === 1 && au.json.count >= 2 && au.json.nextCursor === 1, JSON.stringify(au.json)?.slice(0, 200));
        const au2 = await http("GET", `${LIVE}/api/live-stream/${sid}/audience?cursor=${au.json?.count - 1}&limit=50`, { token: V.token });
        check("audience last page has nextCursor null", au2.status === 200 && au2.json.viewers?.length === 1 && au2.json.nextCursor === null, JSON.stringify(au2.json)?.slice(0, 200));

        let viewerRoom = null;
        if (rtc) {
            viewerRoom = await lkJoin(jv.json.token);
            rooms.push(viewerRoom);
            await wait(1500);
            check("LiveKit: host does not see the hidden listener", !sees(hostRoom, V.userId));
            check("LiveKit: listener can't publish a mic", (await viewerRoom.mic()) === false);
        }

        // ---- request → approve ----
        const r1 = await sv.ack("party_request_seat", { streamId: sid });
        check("request ack ok", r1.success === true, JSON.stringify(r1));
        const q = await sh.next("party_queue", (d) => d.requests?.some((r) => r.userId === V.userId));
        check("host gets the queue", Boolean(q));
        const ap = await sh.ack("party_approve", { streamId: sid, targetUserId: V.userId });
        check("approve ack ok", ap.success === true, JSON.stringify(ap));
        const seated = await sv.next("party_seated");
        check("viewer seated on seat 2", seated?.seat === 2, JSON.stringify(seated));
        if (rtc) {
            await wait(2000);
            check("LiveKit: seated user publishes a mic on the same connection", await viewerRoom.mic());
            await wait(1500);
            check("LiveKit: host now sees the speaker", sees(hostRoom, V.userId));
        }
        const snap = await sx.next("party_seats", (d) => d.seats?.[1]?.userId === V.userId);
        check("room gets the seat snapshot", Boolean(snap));
        const rj = await http("GET", `${LIVE}/api/live-stream/${sid}/rejoin-token`, { token: V.token });
        check("rejoin token now speaker", rj.status === 200 && isSpeaker(grants(rj.json.token)), JSON.stringify(rj.json)?.slice(0, 200));

        // ---- move, refusals ----
        const mv = await sv.ack("party_move_seat", { streamId: sid, seat: 7 });
        check("move to seat 7", mv.success === true, JSON.stringify(mv));
        const m1 = await sv.ack("party_move_seat", { streamId: sid, seat: 1 });
        check("seat 1 refused", m1.success === false, JSON.stringify(m1));
        const ls = await sv.ack("request_to_join_sheet", { streamId: sid });
        check("live sheet event refused in party (PARTY_ROOM)", ls?.code === "PARTY_ROOM", JSON.stringify(ls));
        const na = await sx.ack("party_approve", { streamId: sid, targetUserId: V.userId });
        check("plain user can't approve", na.success === false && na.code === "NOT_AUTHORIZED", JSON.stringify(na));
        const bad = await sv.ack("party_move_seat", { streamId: sid, seat: 99 });
        check("bad payload refused", bad.code === "INVALID_PAYLOAD", JSON.stringify(bad));

        // ---- host mute ----
        const hm = await sh.ack("party_host_mute", { streamId: sid, targetSeat: 7, muted: true });
        check("host mute by seat", hm.success === true, JSON.stringify(hm));
        const rjm = await http("GET", `${LIVE}/api/live-stream/${sid}/rejoin-token`, { token: V.token });
        check("host-muted user rejoins as listener", isListener(grants(rjm.json.token)));
        const su = await sv.ack("party_self_mute", { streamId: sid, muted: false });
        check("self-unmute refused while host-muted", su.success === false && su.code === "HOST_MUTED", JSON.stringify(su));
        const hu = await sh.ack("party_host_mute", { streamId: sid, targetUserId: V.userId, muted: false });
        check("host unmute", hu.success === true);

        // ---- room admin ----
        // Room admins persist per host (host:admins + live_stream_admins), so toggle until promoted.
        let ta = await http("POST", `${LIVE}/api/live-stream/${sid}/toggle-admin`, { token: H.token, body: { targetUserId: A.userId } });
        if (ta.json?.isAdmin === false) ta = await http("POST", `${LIVE}/api/live-stream/${sid}/toggle-admin`, { token: H.token, body: { targetUserId: A.userId } });
        check("make room admin", ta.status === 200 && ta.json?.isAdmin === true, JSON.stringify(ta.json)?.slice(0, 200));
        const rx = await sx.ack("party_request_seat", { streamId: sid });
        check("extra requests", rx.success === true);
        const aq = await sa.next("party_queue", (d) => d.requests?.some((r) => r.userId === X.userId));
        check("room admin gets the queue", Boolean(aq));
        const rej = await sa.ack("party_reject", { streamId: sid, targetUserId: X.userId });
        check("admin rejects", rej.success === true, JSON.stringify(rej));
        check("extra told rejected", Boolean(await sx.next("party_request_rejected")));
        await sx.ack("party_request_seat", { streamId: sid });
        const aap = await sa.ack("party_approve", { streamId: sid, targetUserId: X.userId });
        const xs = await sx.next("party_seated");
        check("admin approves → lowest free seat (2)", aap.success === true && xs?.seat === 2, JSON.stringify({ aap, xs }));
        const rm = await sa.ack("party_remove", { streamId: sid, targetSeat: 1 });
        check("admin can't remove the host", rm.success === false, JSON.stringify(rm));

        // ---- multi-target gifts (phase 3): V on seat 7, X on seat 2; the host sends ----
        const gr = await http("GET", `${LIVE}/api/live-stream/gifts`, { token: H.token });
        const gift = (gr.json?.data || gr.json?.gifts || []).flatMap((x) => x.gifts || [x])
            // Same lucky rule as the server (flag OR category "lucky"); VIP-only gifts need a VIP sender.
            .filter((g) => g.coinCost && g.isActive !== false && !g.vip_only && !g.isLucky
                && !["lucky"].includes(String(g.gift_categories?.name || "").toLowerCase())
                && !["lucky"].includes(String(g.gift_categories?.slug || "").toLowerCase()))
            .sort((a, b) => a.coinCost - b.coinCost)[0];
        check("found a plain (non-lucky) gift", Boolean(gift), JSON.stringify(gift)?.slice(0, 100));
        // A lucky gift to several seats is refused (pool math is per send).
        const lucky = (gr.json?.data || []).find((g) => g.isLucky || String(g.gift_categories?.name || "").toLowerCase() === "lucky");
        if (lucky) {
            const lk = await http("POST", `${LIVE}/api/live-stream/${sid}/send-gift`, { token: H.token, body: { giftId: lucky.id, targetUserIds: [V.userId, X.userId] } });
            check("lucky gift to 2 seats refused (LUCKY_SINGLE_TARGET)", lk.status === 400 && lk.json?.code === "LUCKY_SINGLE_TARGET", JSON.stringify(lk.json));
        }
        const balance = async (u) => (await http("GET", `${LIVE}/api/live-stream/wallet/balance`, { token: u.token })).json?.balance;
        const giftTo = (u, targetUserIds, clientTxId) =>
            http("POST", `${LIVE}/api/live-stream/${sid}/send-gift`, { token: u.token, body: { giftId: gift.id, targetUserIds, ...(clientTxId ? { clientTxId } : {}) } });
        const ns = await giftTo(H, [V.userId, A.userId]);
        check("gift to an unseated user refused", ns.status === 400 && ns.json?.code === "TARGET_NOT_SEATED", JSON.stringify(ns.json));
        const sf0 = await giftTo(H, [H.userId]);
        check("gift to yourself refused", sf0.status === 400 && sf0.json?.code === "SELF_TARGET", JSON.stringify(sf0.json));
        const b0 = await balance(H);
        if (gift && b0 >= 2 * gift.coinCost) {
            const txId = `party-e2e-${Date.now()}`;
            const mg = await giftTo(H, [V.userId, X.userId], txId);
            check("gift to 2 seats: 200, both sent", mg.status === 200 && mg.json.results?.length === 2 && mg.json.results.every((r) => r.success), JSON.stringify(mg.json)?.slice(0, 300));
            check("sendValue = 2 × coinCost", mg.json?.data?.sendValue === 2 * gift.coinCost, JSON.stringify(mg.json?.data));
            const b1 = await balance(H);
            check("charged once per receiver", b0 - b1 === 2 * gift.coinCost, JSON.stringify({ b0, b1 }));
            const rp = await giftTo(H, [V.userId, X.userId], txId);
            const b2 = await balance(H);
            check("retry with the same clientTxId charges nothing", b2 === b1, JSON.stringify({ status: rp.status, b1, b2, r: rp.json?.results }));
        } else {
            console.log(`  skip multi-gift money checks (host balance ${b0}, gift ${gift?.coinCost})`);
        }
        const ab = await balance(A);
        if (gift && ab < gift.coinCost) {
            const poor = await giftTo(A, [V.userId, X.userId]);
            check("insufficient coins: 402, the rest NOT_SENT", poor.status === 402 && poor.json?.code === "INSUFFICIENT_COINS" && poor.json.results?.[1]?.code === "NOT_SENT", JSON.stringify(poor.json)?.slice(0, 300));
        }

        // ---- staff room view ----
        const dv = await http("GET", `${LIVE}/api/live-stream/${sid}`, { token: H.token });
        check("room detail has party + requests for host", Array.isArray(dv.json?.party?.requests) && dv.json.party.mySeat === 1,
            `${dv.status} party=${JSON.stringify(dv.json?.party)?.slice(0, 200)}`);
        const dx = await http("GET", `${LIVE}/api/live-stream/${sid}`, { token: X.token });
        check("room detail hides requests from users", dx.json?.party && dx.json.party.requests === undefined && dx.json.party.mySeat === 2,
            `party=${JSON.stringify(dx.json?.party)?.slice(0, 200)}`);

        // ---- leave seat ----
        const lv2 = await sv.ack("party_leave_seat", { streamId: sid });
        const un = await sv.next("party_unseated");
        check("leave seat", lv2.success === true && un?.reason === "LEFT", JSON.stringify({ lv2, un }));

        // ---- network drop: grace then free ----
        if (!process.env.PARTY_E2E_SKIP_GRACE && rtc) {
            sx.disconnect();
            await wait(3000);
            const g1 = await http("GET", `${LIVE}/api/live-stream/${sid}`, { token: H.token });
            const seat2 = g1.json?.party?.seats?.[1];
            check("dropped user keeps the seat, marked away", seat2?.userId === X.userId && seat2.away === true, JSON.stringify(seat2));
            console.log("  ...  waiting 35 s for the seat grace");
            await wait(35000);
            const g2 = await http("GET", `${LIVE}/api/live-stream/${sid}`, { token: H.token });
            check("seat freed after the grace", g2.json?.party?.seats?.[1]?.empty === true, `${g2.status} ${JSON.stringify(g2.json?.party?.seats?.[1] ?? g2.json)?.slice(0, 300)}`);
        }

        // ---- kick ----
        await sv.ack("party_request_seat", { streamId: sid });
        await sh.ack("party_approve", { streamId: sid, targetUserId: V.userId });
        const k = await http("POST", `${LIVE}/api/live-stream/${sid}/kick`, { token: H.token, body: { targetUserId: V.userId } });
        check("kick 200", k.status === 200, JSON.stringify(k.json)?.slice(0, 200));
        await wait(1000);
        const kv = await http("GET", `${LIVE}/api/live-stream/${sid}`, { token: H.token });
        check("kick freed the seat", !(kv.json?.party?.seats || []).some((s) => s.userId === V.userId));

        // ---- timed-seat accrual → Normal Host basic reward (phase 2) ----
        if (FEMALE_ID && rtc) {
            const F = await login(FEMALE_ID);
            const basic = async () => {
                const r = await http("GET", `${API}/rewards`, { token: F.token });
                return (r.json?.data ?? r.json)?.normalHostReward?.basicReward ?? null;
            };
            const b0 = await basic();
            check("female QA user has a basicReward block", Boolean(b0), JSON.stringify(b0)?.slice(0, 200));
            const jf = await http("POST", `${LIVE}/api/live-stream/join/${sid}`, { token: F.token, body: {} });
            const sf = await connect(F);
            sf.emit("join_stream", { streamId: sid });
            await wait(1000);
            const femRoom = await lkJoin(jf.json.token);
            rooms.push(femRoom);
            await sf.ack("party_request_seat", { streamId: sid });
            await sh.ack("party_approve", { streamId: sid, targetUserId: F.userId });
            const fs1 = await sf.next("party_seated");
            check("female seated on a timed seat (2-4)", fs1?.seat >= 2 && fs1?.seat <= 4, JSON.stringify(fs1));
            await wait(2000);
            check("female publishes an unmuted mic", await femRoom.mic());
            console.log("  ...  accruing for 95 s (reconcile ticks every 15 s)");
            await wait(95_000);
            const st = await sf.next("party_seat_time", (d) => d.streamId === sid && d.counting === true && d.secondsToday > 0, 1000);
            check("party_seat_time counter reaches the seated female", Boolean(st), JSON.stringify(sf.log.filter((e) => e.event === "party_seat_time").slice(-2)));
            const b1 = await basic();
            check("provisional party minutes show while seated (>= 1)",
                (b1?.partySeatMinutes ?? 0) >= (b0?.partySeatMinutes ?? 0) + 1, JSON.stringify({ before: b0?.partySeatMinutes, now: b1?.partySeatMinutes }));
            // completedMinutes floors live+party seconds (capped at requiredMinutes), so it may be 1 above the sum of the floors.
            const parts = (b1?.liveMinutes ?? 0) + (b1?.partySeatMinutes ?? 0);
            check("completedMinutes includes party minutes", b1 && (b1.completedMinutes === b1.requiredMinutes || b1.completedMinutes - parts <= 1) && b1.completedMinutes >= Math.min(parts, b1.requiredMinutes), JSON.stringify(b1));
            if (ADMIN_HOOK) {
                const a = await adminHook(sid, F.userId, "MUTE", "UNMUTE");
                check("admin GET party: 12 seats with seat state", a?.get?.status === 200 && a.get.seats === 12 && a.get.hasSeatState === true, JSON.stringify(a?.get));
                check("admin view: female counting on a timed seat", a?.get?.target?.timed === true && a.get.target.counting === true && a.get.target.partySecondsToday > 0, JSON.stringify(a?.get?.target));
                check("admin seat-action on an unseated user is refused", a?.notSeated?.status === 400, JSON.stringify(a?.notSeated));
                const [m, u] = a?.steps || [];
                check("admin MUTE queued and applied by Live-server", m?.postStatus === 200 && m.hostMuted === true, JSON.stringify(m));
                check("admin UNMUTE applied", u?.postStatus === 200 && u.hostMuted === false, JSON.stringify(u));
                check("admin seat actions audited", a?.auditRows === 2, String(a?.auditRows));
            }
            const mu = await sf.ack("party_self_mute", { streamId: sid, muted: true });
            check("female self-mutes", mu.success === true, JSON.stringify(mu));
            await wait(3000);
            const b2 = await basic();
            await wait(35_000); // two ticks while muted: nothing may grow
            const b3 = await basic();
            check("muted time doesn't count", b3?.partySeatMinutes === b2?.partySeatMinutes, JSON.stringify({ b2: b2?.partySeatMinutes, b3: b3?.partySeatMinutes }));
            if (ADMIN_HOOK) {
                const r = await adminHook(sid, F.userId, "REMOVE");
                const st = r?.steps?.[0];
                check("admin REMOVE frees the seat", st?.postStatus === 200 && st.seated === false, JSON.stringify(st));
                const ev = await sf.next("party_unseated", (d) => d?.streamId === sid, 3000);
                check("removed user gets party_unseated", Boolean(ev), JSON.stringify(sf.log.slice(-4).map((e) => e.event)));
            } else {
                await sf.ack("party_leave_seat", { streamId: sid });
            }
            sf.disconnect();
            console.log(`  info accrual stream=${sid} female=${F.userId} male=${V.userId} host=${H.userId}`);
        }

        for (const s of [sh, sv, sa, sx]) s.connected && s.disconnect();
    } finally {
        for (const r of rooms) await r.leave();
        const end = await http("POST", `${LIVE}/api/live-stream/end/${sid}`, { token: H.token });
        check("end 200", end.status === 200, JSON.stringify(end.json)?.slice(0, 200));
        const after = await http("GET", `${LIVE}/api/live-stream/${sid}`, { token: H.token });
        check("ended room has no party view", !after.json?.party, JSON.stringify(after.json?.party)?.slice(0, 100));
    }
};

run()
    .catch((err) => { failures++; console.error("ERROR", err); })
    .finally(() => {
        console.log(`\n${passes} passed, ${failures} failed`);
        process.exit(failures ? 1 : 0);
    });
