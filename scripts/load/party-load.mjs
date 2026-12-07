// Party room load test. Run ONLY against a local stack, never staging/production (staging shares the prod LiveKit).
// Setup used 2026-12-07 (results: ol-node-rest docs/context/PARTY_LOAD_TEST_2026-12-07.md):
//   docker: postgres:16-alpine :5440 (ol-node-rest `prisma migrate deploy`), redis:7 :6392,
//           livekit/livekit-server --dev --node-ip 127.0.0.1 --keys "<key>: <secret>" (7880, 7881, 7882/udp)
//   seed users: uuid 00000000-0000-4000-8000-<12-digit n>, n = 0..2100 (0 host, 1..11 female seat users)
//   Live-server: NODE_ENV=production IS_TEST=1 PARTY_ROOMS_ENABLED=true + DATABASE_URL/REDIS_URL/LIVEKIT_*/JWT_SECRET
// RTC_LISTENERS > ~50 overloads a Windows client (WebRTC timeouts on the client side); use livekit-cli load-test
// inside docker for SFU numbers instead.
// Party room load test against a LOCAL stack (Live-server + Postgres + Redis + LiveKit in docker).
// Users: 0 = host, 1..11 = seat users, 12.. = listeners (seeded uuids 00000000-0000-4000-8000-<12-digit n>).
// env: LIVE (http://127.0.0.1:4101), LK_URL (ws://127.0.0.1:7880), LISTENERS (2089), RTC_LISTENERS (150),
//      JWT_SECRET, LS_NM (Live-server node_modules), RTC_NM (dir with @livekit/rtc-node), REPORT (json path)
import { createRequire } from "module";
import path from "path";
import fs from "fs";
import { pathToFileURL } from "url";

const LIVE = process.env.LIVE || "http://127.0.0.1:4101";
const LK_URL = process.env.LK_URL || "ws://127.0.0.1:7880";
for (const u of [LIVE, LK_URL]) {
    if (!["127.0.0.1", "localhost"].includes(new URL(u).hostname)) { console.error(`Refusing to load-test a non-local host: ${u}`); process.exit(2); }
}
const lsReq = createRequire(path.resolve(process.env.LS_NM || "node_modules", "package.json"));
const { io } = lsReq("socket.io-client");
const jwt = lsReq("jsonwebtoken");
const rtcReq = createRequire(path.resolve(process.env.RTC_NM, "package.json"));
const rtc = await import(pathToFileURL(rtcReq.resolve("@livekit/rtc-node")).href);

const N = Number(process.env.LISTENERS || 2089);
const RTC_N = Number(process.env.RTC_LISTENERS || 150);
const CONC = Number(process.env.CONCURRENCY || 100);
const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const token = (n) => jwt.sign({ userId: uid(n), sub: uid(n), type: "access" }, process.env.JWT_SECRET, { expiresIn: "6h" });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();
const report = { config: { N, RTC_N, CONC, LIVE, LK_URL }, phases: {} };
const pct = (arr, p) => { if (!arr.length) return null; const s = [...arr].sort((a, b) => a - b); return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]); };
const stats = (arr) => ({ n: arr.length, p50: pct(arr, 50), p95: pct(arr, 95), p99: pct(arr, 99), max: arr.length ? Math.round(Math.max(...arr)) : null });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const http = async (method, url, tok, body) => {
    const t0 = now();
    try {
        const res = await fetch(url, {
            method,
            headers: { "content-type": "application/json", authorization: `Bearer ${tok}`, "x-client-features": "party" },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(30000),
        });
        let json = null; try { json = await res.json(); } catch {}
        return { status: res.status, json, ms: now() - t0 };
    } catch (e) { return { status: 0, json: { error: e.message }, ms: now() - t0 }; }
};

const connect = (n) => new Promise((resolve) => {
    const t0 = now();
    const s = io(LIVE, { transports: ["websocket"], auth: { token: token(n), userId: uid(n) }, query: { userId: uid(n), features: "party" }, reconnection: false, timeout: 30000 });
    s.counts = {}; s.seats = new Map(); s.n = n;
    s.onAny((ev, data) => {
        s.counts[ev] = (s.counts[ev] || 0) + 1;
        if (ev === "party_seats" && data?.seatVersion != null && !s.seats.has(data.seatVersion)) s.seats.set(data.seatVersion, now());
        if (ev === "party_seats") { s.lastSeats = data.seats; if (s.lastV != null && data.seatVersion < s.lastV) s.outOfOrder = (s.outOfOrder || 0) + 1; s.lastV = data.seatVersion; }
    });
    s.ack = (ev, data) => s.timeout(15000).emitWithAck(ev, data).catch((e) => ({ success: false, code: `NO_ACK:${e.message}` }));
    s.once("connect", () => resolve({ s, ms: now() - t0, ok: true }));
    s.once("connect_error", (e) => resolve({ s, ms: now() - t0, ok: false, err: e.message }));
});

const pool = async (items, conc, fn) => {
    let i = 0; const out = [];
    await Promise.all(Array.from({ length: conc }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
    return out;
};

// ---- health sampler ----
const health = [];
let sampling = true;
const sampler = (async () => {
    while (sampling) {
        const t0 = now();
        try {
            const r = await fetch(`${LIVE}/live-health`, { signal: AbortSignal.timeout(10000) });
            const j = await r.json();
            health.push({ t: Date.now(), lagP99: j.eventLoopLagP99Ms, healthMs: Math.round(now() - t0) });
        } catch (e) { health.push({ t: Date.now(), error: e.message, healthMs: Math.round(now() - t0) }); }
        await wait(1000);
    }
})();
const phaseHealth = (t0, t1) => {
    const h = health.filter((x) => x.t >= t0 && x.t <= t1);
    return { lagP99Max: Math.max(0, ...h.map((x) => x.lagP99 || 0)), healthMsMax: Math.max(0, ...h.map((x) => x.healthMs)), errors: h.filter((x) => x.error).length };
};
const phase = async (name, fn) => {
    const t0 = Date.now(); log(`== ${name}`);
    const r = await fn();
    report.phases[name] = { ...r, durationMs: Date.now() - t0, health: phaseHealth(t0, Date.now()) };
    log(name, JSON.stringify(report.phases[name]));
};

const rooms = [];
let sid, host, listeners = [], seatSocks = [];
try {
    // ---- go live ----
    await phase("goLive", async () => {
        const gl = await http("POST", `${LIVE}/api/live-stream/go-live`, token(0), { title: "Load party", heading: "load", roomType: "PARTY" });
        if (gl.status !== 201) throw new Error(`go-live ${gl.status} ${JSON.stringify(gl.json)}`);
        sid = gl.json.data.streamId;
        const hr = new rtc.Room(); await hr.connect(LK_URL, gl.json.token, { autoSubscribe: false, dynacast: false }); rooms.push(hr);
        const src = new rtc.AudioSource(48000, 1);
        await hr.localParticipant.publishTrack(rtc.LocalAudioTrack.createAudioTrack("mic", src), Object.assign(new rtc.TrackPublishOptions(), { source: rtc.TrackSource.SOURCE_MICROPHONE }));
        hr.timer = setInterval(() => src.captureFrame(new rtc.AudioFrame(new Int16Array(480), 48000, 1, 480)).catch(() => {}), 10);
        host = (await connect(0)).s;
        host.emit("join_stream", { streamId: sid });
        host.hb = setInterval(() => host.emit("stream_heartbeat", { streamId: sid }), 5000);
        return { status: gl.status, ms: Math.round(gl.ms), sid };
    });

    // ---- ramp: N listeners connect + join ----
    await phase("ramp", async () => {
        const joinMs = [], connMs = [], errs = {};
        const ids = Array.from({ length: N }, (_, i) => 12 + i);
        const t0 = now();
        const res = await pool(ids, CONC, async (n) => {
            const c = await connect(n); connMs.push(c.ms);
            if (!c.ok) { errs[`connect:${c.err}`] = (errs[`connect:${c.err}`] || 0) + 1; return c.s; }
            const j = await http("POST", `${LIVE}/api/live-stream/join/${sid}`, token(n), {});
            joinMs.push(j.ms);
            if (j.status !== 200) { const k = `join:${j.status}:${j.json?.code || j.json?.message || ""}`; errs[k] = (errs[k] || 0) + 1; }
            else c.s.lkToken = j.json.token;
            c.s.emit("join_stream", { streamId: sid });
            return c.s;
        });
        listeners = res;
        const rampSec = (now() - t0) / 1000;
        await wait(5000); // let the last audience flush land
        const detail = await http("GET", `${LIVE}/api/live-stream/${sid}`, token(0));
        const hostAud = host.counts.party_audience || 0, hostJoined = host.counts.user_joined || 0;
        const perListenerAud = listeners.map((s) => s.counts.party_audience || 0);
        const perListenerAll = listeners.map((s) => Object.values(s.counts).reduce((a, b) => a + b, 0));
        return {
            rampSec: Math.round(rampSec), joinsPerSec: Math.round(N / rampSec), connectMs: stats(connMs), joinMs: stats(joinMs), errors: errs,
            detailMs: Math.round(detail.ms), detailAudienceCount: detail.json?.audienceCount, detailViewersReturned: detail.json?.viewers?.length,
            hostEvents: { party_audience: hostAud, user_joined: hostJoined },
            listenerEventsDuringRamp: { audience: stats(perListenerAud), allEvents: stats(perListenerAll) },
            socketsConnected: listeners.filter((s) => s.connected).length,
        };
    });

    // ---- the late joiner: a join into the full room ----
    await phase("lateJoin", async () => {
        const ms = [];
        for (let k = 0; k < 5; k++) { const j = await http("POST", `${LIVE}/api/live-stream/join/${sid}`, token(12 + k), {}); ms.push(j.ms); }
        return { rejoinMs: stats(ms) };
    });

    // ---- seat fill: 11 users request, host approves; fan-out to every listener ----
    const fanout = async (fromV, toV) => {
        const lat = [], missing = [];
        for (let v = fromV; v <= toV; v++) {
            const t = host.seats.get(v); // host's receipt ~ emit time (same box)
            if (t == null) continue; // version without a seat broadcast (queue-only change)
            const got = listeners.filter((s) => s.connected).map((s) => s.seats.get(v));
            missing.push(got.filter((x) => x == null).length);
            for (const x of got) if (x != null && t != null) lat.push(Math.max(0, x - t));
        }
        return { fanoutVsHostMs: stats(lat), broadcastVersions: missing.length, maxMissingPerVersion: Math.max(0, ...missing), totalMissed: missing.reduce((a, b) => a + b, 0) };
    };
    await phase("seatFill", async () => {
        const v0 = host.lastV ?? 0;
        const ackMs = [], seatedMs = [], fails = [];
        for (let n = 1; n <= 11; n++) {
            const c = await connect(n); seatSocks.push(c.s);
            const j = await http("POST", `${LIVE}/api/live-stream/join/${sid}`, token(n), {});
            c.s.lkToken = j.json?.token; c.s.emit("join_stream", { streamId: sid });
            await wait(300);
            const rq = await c.s.ack("party_request_seat", { streamId: sid });
            if (!rq.success) fails.push(`req${n}:${rq.code}`);
            const t0 = now();
            const seatedP = new Promise((res) => { c.s.once("party_seated", () => res(now() - t0)); setTimeout(() => res(null), 15000); });
            const ap = await host.ack("party_approve", { streamId: sid, targetUserId: uid(n) });
            ackMs.push(now() - t0);
            if (!ap.success) fails.push(`approve${n}:${ap.code}`);
            const sm = await seatedP; if (sm != null) seatedMs.push(sm); else fails.push(`seated${n}:timeout`);
        }
        await wait(3000);
        const f = await fanout(v0 + 1, host.lastV);
        return { approveAckMs: stats(ackMs), seatedEventMs: stats(seatedMs), fails, ...f, seatVersion: host.lastV };
    });

    // ---- LiveKit: 3 seated speakers publish, RTC_N listeners subscribe ----
    await phase("livekit", async () => {
        const speakers = seatSocks;
        let pubOk = 0;
        for (const s of speakers) {
            const tk = await http("GET", `${LIVE}/api/live-stream/${sid}/rejoin-token`, token(s.n));
            const r = new rtc.Room(); await r.connect(LK_URL, tk.json?.token || s.lkToken, { autoSubscribe: false, dynacast: false }); rooms.push(r);
            const src = new rtc.AudioSource(48000, 1);
            try {
                await r.localParticipant.publishTrack(rtc.LocalAudioTrack.createAudioTrack("mic", src), Object.assign(new rtc.TrackPublishOptions(), { source: rtc.TrackSource.SOURCE_MICROPHONE }));
                const buf = new Int16Array(480); if (pubOk < 3) for (let i = 0; i < 480; i++) buf[i] = Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 48000));
                r.timer = setInterval(() => src.captureFrame(new rtc.AudioFrame(buf, 48000, 1, 480)).catch(() => {}), 10);
                pubOk++;
            } catch { /* counted */ }
        }
        const connMs = [], subMs = [], errs = {};
        let cannotPublish = 0, tried = 0;
        await pool(listeners.slice(0, RTC_N), 20, async (s, k) => {
            const t0 = now();
            const r = new rtc.Room();
            const subP = new Promise((res) => { let c = 0; r.on(rtc.RoomEvent.TrackSubscribed, () => { c++; if (c === 1 + speakers.length) res(now() - t0); }); setTimeout(() => res(null), 30000); });
            try {
                await r.connect(LK_URL, s.lkToken, { autoSubscribe: true, dynacast: false }); connMs.push(now() - t0); rooms.push(r);
                const sm = await subP; if (sm != null) subMs.push(sm); else errs.subscribeTimeout = (errs.subscribeTimeout || 0) + 1;
                if (k < 10) {
                    tried++;
                    const src = new rtc.AudioSource(48000, 1);
                    const ok = await Promise.race([
                        r.localParticipant.publishTrack(rtc.LocalAudioTrack.createAudioTrack("x", src), Object.assign(new rtc.TrackPublishOptions(), { source: rtc.TrackSource.SOURCE_MICROPHONE })).then(() => true, () => false),
                        wait(6000).then(() => false),
                    ]);
                    if (!ok) cannotPublish++;
                }
            } catch (e) { errs[e.message] = (errs[e.message] || 0) + 1; }
        });
        await wait(35000); // two reconcile passes with everyone in LiveKit
        const view = await http("GET", `${LIVE}/api/live-stream/${sid}`, token(0));
        const seats = view.json?.party?.seats || [];
        return {
            speakersPublishing: pubOk, listenerConnectMs: stats(connMs), allTracksSubscribedMs: stats(subMs), errors: errs,
            listenersBlockedFromPublishing: `${cannotPublish}/${tried}`,
            seatedAfterReconcile: seats.filter((x) => x.userId && !x.away).length, awayAfterReconcile: seats.filter((x) => x.away).length,
        };
    });

    // ---- churn: rapid seat actions with all listeners attached ----
    await phase("seatChurn", async () => {
        const v0 = host.lastV;
        const ackMs = [], codes = {};
        const ops = [];
        for (let k = 0; k < 40; k++) {
            const s = seatSocks[k % seatSocks.length];
            ops.push(k % 2 === 0 ? ["party_self_mute", { streamId: sid, muted: k % 4 === 0 }, s] : ["party_move_seat", null, s]);
        }
        for (const [ev, d0, s] of ops) {
            let data = d0;
            if (!data) { const free = (host.lastSeats || []).map((x, i) => (!x.userId && i > 0 ? i + 1 : null)).filter(Boolean); data = { streamId: sid, seat: free[0] || 12 }; }
            const t0 = now(); const a = await s.ack(ev, data); ackMs.push(now() - t0);
            const key = a.success ? "ok" : a.code; codes[key] = (codes[key] || 0) + 1;
            await wait(100); // ~5-10 actions/s across the room
        }
        await wait(4000);
        const f = await fanout(v0 + 1, host.lastV);
        const ooo = listeners.reduce((a, s) => a + (s.outOfOrder || 0), 0);
        return { actions: ops.length, ackMs: stats(ackMs), codes, versions: host.lastV - v0, outOfOrderDeliveries: ooo, ...f };
    });

    // ---- audience paging ----
    await phase("audiencePaging", async () => {
        let cursor = 0, pages = 0, total = 0; const ms = []; const seen = new Set();
        while (cursor != null && pages < 100) {
            const r = await http("GET", `${LIVE}/api/live-stream/${sid}/audience?cursor=${cursor}&limit=100`, token(0));
            ms.push(r.ms); pages++;
            for (const v of r.json?.viewers || []) seen.add(v.userId || v.id);
            total = r.json?.count; cursor = r.json?.nextCursor ?? null;
        }
        return { pages, count: total, distinctViewers: seen.size, pageMs: stats(ms) };
    });

    // ---- listener churn: 300 leave + 300 rejoin at once ----
    await phase("listenerChurn", async () => {
        const out = listeners.slice(RTC_N, RTC_N + 300);
        const ms = [], errs = {};
        await pool(out, 100, async (s) => { const r = await http("POST", `${LIVE}/api/live-stream/leave/${sid}`, token(s.n)); ms.push(r.ms); if (r.status !== 200) errs[`leave:${r.status}`] = (errs[`leave:${r.status}`] || 0) + 1; s.emit("leave_stream", { streamId: sid }); });
        await pool(out, 100, async (s) => { const r = await http("POST", `${LIVE}/api/live-stream/join/${sid}`, token(s.n), {}); ms.push(r.ms); if (r.status !== 200) errs[`join:${r.status}`] = (errs[`join:${r.status}`] || 0) + 1; s.emit("join_stream", { streamId: sid }); });
        await wait(4000);
        const d = await http("GET", `${LIVE}/api/live-stream/${sid}`, token(0));
        return { requestMs: stats(ms), errors: errs, audienceCountAfter: d.json?.audienceCount };
    });
} catch (e) {
    report.error = e.stack || e.message;
    log("ERROR", e.message);
} finally {
    // ---- end ----
    if (sid) {
        const endedP = Promise.all(listeners.filter((s) => s?.connected).map((s) => new Promise((res) => { const t0 = now(); s.once("stream_ended", () => res(now() - t0)); setTimeout(() => res(null), 20000); })));
        const e = await http("POST", `${LIVE}/api/live-stream/end/${sid}`, token(0));
        const got = await endedP;
        report.phases.end = { status: e.status, ms: Math.round(e.ms), streamEndedReceived: got.filter((x) => x != null).length, of: got.length, receiveMs: stats(got.filter((x) => x != null)) };
        log("end", JSON.stringify(report.phases.end));
    }
    sampling = false; await sampler;
    clearInterval(host?.hb);
    for (const r of rooms) { clearInterval(r.timer); await r.disconnect().catch(() => {}); }
    for (const s of [host, ...listeners, ...seatSocks]) s?.disconnect?.();
    report.healthOverall = { samples: health.length, lagP99Max: Math.max(0, ...health.map((x) => x.lagP99 || 0)), healthMsMax: Math.max(0, ...health.map((x) => x.healthMs)) };
    fs.writeFileSync(process.env.REPORT || "party-load-report.json", JSON.stringify(report, null, 2));
    log("report written");
    setTimeout(() => process.exit(0), 500);
}
