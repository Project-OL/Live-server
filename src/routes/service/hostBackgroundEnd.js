import prisma from '../../config/prisma.js';
import { client as redisClient } from '../../config/redis.js';
import { liveStreamWhere } from './hostAway.js';

/**
 * Host left the app: tell viewers, and end the live if the host is not back in time
 * (LIVE-70, 2026-12-13).
 *
 * App 2.0.0+28 keeps the host's socket and LiveKit session open in the background, but the camera
 * (beauty filter) stops sending frames while the track stays "published". Viewers sat on a frozen
 * picture with "Host's network is unstable", and neither the 90 s disconnect timer nor the 5-minute
 * no-video rule could see it. This restores the old behaviour (live closes after 90 s away)
 * using the app's own lifecycle reports:
 *   - client-events HOST_BACKGROUND / HOST_RESUME (app >= 1.0.0+2x, usually 5-60 s late),
 *   - socket host_background / host_foreground (when the app sends them),
 *   - the host's join_stream, and any foreground-only telemetry (VIDEO_TX / JOIN_TIMING) after
 *     the background, as proof the host is back.
 *
 * On background: host_network { state: 'reconnecting', reason: 'host_background' } to the room.
 * On return: host_network { state: 'back' }.
 * Not back within LIVE_HOST_BG_END_MS (default 90 s) of the report: the heartbeat sweep ends the
 * live (reason HOST_BACKGROUND, failure code HOST_BACKGROUND_TIMEOUT).
 *
 * Switch: LIVE_HOST_BG_END_MODE = off | log | enforce (default enforce). The Redis key
 * live:cfg:host_bg_end_mode (same values) overrides it without a restart.
 *
 * Redis:
 *   stream:host_bg:<streamId>   JSON { userId, since, at }  TTL grace + 10 min
 *   host:bg_stream:<userId>     streamId                    same TTL (clear by user)
 *   stream:host_fg_at:<streamId> last return (client ms)    TTL 6 h (drops stale backgrounds)
 */
const DEFAULT_GRACE_MS = 90_000;
const MODE_OVERRIDE_KEY = 'live:cfg:host_bg_end_mode';
const MODES = new Set(['off', 'log', 'enforce']);
const FG_TTL_SEC = 6 * 3600;

export const hostBgKey = (streamIdKey) => `stream:host_bg:${streamIdKey}`;
const userKey = (userId) => `host:bg_stream:${userId}`;
const fgKey = (streamIdKey) => `stream:host_fg_at:${streamIdKey}`;
const netStateKey = (streamIdKey, userId) => `live:netstate:stream:${streamIdKey}:${userId}`;

export const hostBgGraceMs = () => {
    const n = Number(process.env.LIVE_HOST_BG_END_MS);
    if (!Number.isFinite(n) || n <= 0) return DEFAULT_GRACE_MS;
    return Math.min(Math.max(n, 30_000), 600_000);
};

const envMode = () => {
    const m = String(process.env.LIVE_HOST_BG_END_MODE || 'enforce').trim().toLowerCase();
    return MODES.has(m) ? m : 'enforce';
};

let cachedMode = null;
let cachedAt = 0;
/** off | log | enforce. Redis override is re-read at most every 10 s. */
export const hostBgMode = async (redis = redisClient, now = Date.now()) => {
    if (cachedMode && now - cachedAt < 10_000) return cachedMode;
    let mode = envMode();
    try {
        if (redis?.isOpen) {
            const o = String((await redis.get(MODE_OVERRIDE_KEY)) || '').trim().toLowerCase();
            if (MODES.has(o)) mode = o;
        }
    } catch {
        /* keep the env mode */
    }
    cachedMode = mode;
    cachedAt = now;
    return mode;
};
export const _resetModeCache = () => {
    cachedMode = null;
    cachedAt = 0;
};

const notify = async (redis, streamIdKey, userId, state, mode, deps = {}) => {
    // LIVE-71: viewers on newer apps get `live_state` (away / back), whatever this rule's mode.
    // Loaded lazily: liveState imports this module.
    const publish = deps.publishLiveState || (await import('./liveState.js')).publishLiveState;
    await publish(streamIdKey, deps.liveStateDeps || {});
    if (mode !== 'enforce') return;
    try {
        await redis.set(netStateKey(streamIdKey, userId), state, { EX: 600 });
    } catch {
        /* the notice still goes out */
    }
    // Loaded lazily: socket-live-service imports this module.
    const broadcast = deps.broadcast || (await import('./socket-live-service.js')).broadcastToStream;
    broadcast(streamIdKey, 'host_network', {
        streamId: streamIdKey,
        state,
        ...(state === 'reconnecting' ? { reason: 'host_background' } : {}),
    });
};

/**
 * The host's app went to the background. `ref` = streamId or DB id; `occurredAt` = client time (ms)
 * when known, used only to order it against a return report.
 */
export const markHostBackground = async (ref, userId, { occurredAt = null, source = 'app' } = {}, deps = {}) => {
    const redis = deps.redis || redisClient;
    const db = deps.prisma || prisma;
    const now = deps.now ?? Date.now();
    try {
        const mode = await hostBgMode(redis, now);
        if (mode === 'off' || !ref || !userId || !redis?.isOpen) return { ok: false, why: 'skip' };
        const stream = await db.liveStream.findFirst({
            where: liveStreamWhere(ref),
            select: { id: true, streamId: true, userId: true, roomType: true },
        });
        if (!stream) return { ok: false, why: 'not_live' };
        if (stream.userId !== userId) return { ok: false, why: 'not_host' };
        // Party rooms are audio only; their audio keeps working in the background.
        if (stream.roomType === 'PARTY') return { ok: false, why: 'party' };
        const streamIdKey = stream.streamId || stream.id;
        const lastFg = Number(await redis.get(fgKey(streamIdKey)));
        if (occurredAt && Number.isFinite(lastFg) && lastFg >= occurredAt) return { ok: false, why: 'stale' };
        const ttl = Math.ceil(hostBgGraceMs() / 1000) + 600;
        const fresh = await redis.set(
            hostBgKey(streamIdKey),
            JSON.stringify({ userId, since: now, at: occurredAt || now }),
            { NX: true, EX: ttl },
        );
        if (fresh === null) return { ok: true, why: 'already', streamIdKey };
        await redis.set(userKey(userId), streamIdKey, { EX: ttl });
        console.log(`[Host Background] mode=${mode} host ${userId} left the app in stream ${streamIdKey} (${source}); ends in ${hostBgGraceMs()} ms unless back.`);
        await notify(redis, streamIdKey, userId, 'reconnecting', mode, deps);
        return { ok: true, streamIdKey };
    } catch (err) {
        console.warn('[Host Background] mark failed:', err.message);
        return { ok: false, why: 'error' };
    }
};

/**
 * The host is back (resume report, socket foreground, join_stream, or foreground-only telemetry).
 * `ref` may be null: the user's current background stream is used.
 */
export const clearHostBackground = async (ref, userId, { occurredAt = null, source = 'app' } = {}, deps = {}) => {
    const redis = deps.redis || redisClient;
    const now = deps.now ?? Date.now();
    try {
        if (!userId || !redis?.isOpen) return false;
        let streamIdKey = null;
        const byUser = await redis.get(userKey(userId));
        if (ref && byUser && (ref === byUser)) streamIdKey = byUser;
        else if (ref) streamIdKey = String(ref);
        else streamIdKey = byUser;
        if (!streamIdKey) return false;
        const at = occurredAt || now;
        const prevFg = Number(await redis.get(fgKey(streamIdKey)));
        if (!Number.isFinite(prevFg) || at > prevFg) await redis.set(fgKey(streamIdKey), String(at), { EX: FG_TTL_SEC });
        let raw = await redis.get(hostBgKey(streamIdKey));
        if (!raw && byUser && byUser !== streamIdKey) {
            // `ref` was the DB id; the key is under the room streamId.
            streamIdKey = byUser;
            raw = await redis.get(hostBgKey(streamIdKey));
        }
        if (!raw) return false;
        let rec = null;
        try {
            rec = JSON.parse(raw);
        } catch {
            rec = null;
        }
        if (rec && rec.userId && rec.userId !== userId) return false;
        // A return that happened before this background (late, out-of-order report) does not clear it.
        if (occurredAt && rec && Number(rec.at) > occurredAt) return false;
        const removed = await redis.del(hostBgKey(streamIdKey));
        await redis.del(userKey(userId)).catch(() => { });
        if (!removed) return false;
        const mode = await hostBgMode(redis, now);
        console.log(`[Host Background] mode=${mode} host ${userId} back in stream ${streamIdKey} (${source}).`);
        await notify(redis, streamIdKey, userId, 'back', mode, deps);
        return true;
    } catch (err) {
        console.warn('[Host Background] clear failed:', err.message);
        return false;
    }
};

/** ms the host has been away past the report, or null when not away / still inside the grace. */
export const hostBackgroundOverdueMs = async (streamIdKey, now = Date.now(), redis = redisClient) => {
    if (!redis?.isOpen) return null;
    const raw = await redis.get(hostBgKey(streamIdKey));
    if (!raw) return null;
    try {
        const rec = JSON.parse(raw);
        const away = now - Number(rec.since);
        return Number.isFinite(away) && away >= hostBgGraceMs() ? away : null;
    } catch {
        return null;
    }
};

export const dropHostBackground = async (streamIdKey, userId, redis = redisClient) => {
    if (!redis?.isOpen) return;
    await redis.del(hostBgKey(streamIdKey)).catch(() => { });
    if (userId) await redis.del(userKey(userId)).catch(() => { });
};

// LIVE-71: the in-app minimize overlay (HOST_MINIMIZE / HOST_RESTORE) is also in the foreground.
const FOREGROUND_ONLY = new Set(['HOST_RESUME', 'VIDEO_TX', 'JOIN_TIMING', 'HOST_MINIMIZE', 'HOST_RESTORE']);

/**
 * Apply lifecycle reports from one client-events batch, oldest first. Never throws.
 * `events` = the raw accepted events.
 */
export const applyClientLifecycleEvents = async (userId, events, deps = {}) => {
    const list = (Array.isArray(events) ? events : [])
        .filter((e) => e && typeof e === 'object' && (e.failureCode === 'HOST_BACKGROUND' || FOREGROUND_ONLY.has(e.failureCode)))
        .map((e) => ({ code: e.failureCode, streamId: typeof e.streamId === 'string' && e.streamId ? e.streamId.slice(0, 64) : null, at: Date.parse(e.occurredAt), role: e.role }))
        .filter((e) => Number.isFinite(e.at))
        .sort((a, b) => a.at - b.at);
    for (const e of list) {
        if (e.code === 'HOST_BACKGROUND') {
            if (e.role && e.role !== 'host') continue;
            if (!e.streamId) continue;
            await markHostBackground(e.streamId, userId, { occurredAt: e.at, source: 'client-event' }, deps);
        } else if (e.code === 'HOST_RESUME' || e.code === 'HOST_MINIMIZE' || e.code === 'HOST_RESTORE' || e.role === 'host' || e.code === 'VIDEO_TX') {
            await clearHostBackground(e.streamId, userId, { occurredAt: e.at, source: `client-event ${e.code}` }, deps);
        }
    }
};
