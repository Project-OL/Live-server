import { client as redisClient } from '../../config/redis.js';

/**
 * Host-away grace (BACKEND_LIVE_FIXES #2, 2026-12-11).
 *
 * The app emits `host_background { streamId }` when the host's app goes to the background, then
 * disconnects its socket. On iOS the phone then also drops LiveKit, and the heartbeat sweep ended the
 * live after 90 s (prod, 7 days to 2026-12-11: 115 lives ended this way after a background, and in
 * 31% of them the host went live again within 5 minutes).
 *
 * After an owner-checked `host_background`, `stream:host_away:<streamId>` gives the host
 * LIVE_HOST_AWAY_GRACE_MS (default 5 min, 0 = off, at most 15 min) to come back:
 *   - the heartbeat sweep and the socket-disconnect timer treat the live as paused (like a call);
 *   - the live list hides the stream meanwhile (no picture to show);
 *   - `host_foreground`, or the host's `join_stream` on return, clears it. A heartbeat does not: with
 *     the socket kept open in the background (app change 3) heartbeats may go on for a while first.
 * When the key expires and the host is still gone, the sweep ends the live as before (HEARTBEAT_LOST).
 *
 * Redis: stream:host_away:<streamId>  STRING JSON { userId, since }  TTL = the grace
 */
const MAX_GRACE_MS = 15 * 60 * 1000;

export const hostAwayGraceMs = () => {
    const raw = process.env.LIVE_HOST_AWAY_GRACE_MS;
    if (raw === undefined || raw === '') return 5 * 60 * 1000;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(n, MAX_GRACE_MS);
};

export const hostAwayKey = (streamIdKey) => `stream:host_away:${streamIdKey}`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Prisma `where` for a live stream named by its streamId or (uuid) DB id. */
export const liveStreamWhere = (ref) => {
    const s = String(ref);
    return UUID_RE.test(s)
        ? { OR: [{ streamId: s }, { id: s }], isLive: true }
        : { streamId: s, isLive: true };
};

/**
 * Start the grace if `userId` hosts the live named by `ref`.
 * @returns {Promise<{ ok: boolean, why?: string, streamIdKey?: string, graceMs?: number }>}
 */
export const markHostAway = async (ref, userId, { prisma, redis = redisClient, now = Date.now() } = {}) => {
    const graceMs = hostAwayGraceMs();
    if (!graceMs) return { ok: false, why: 'off' };
    if (!userId || !ref) return { ok: false, why: 'missing' };
    if (!redis?.isOpen) return { ok: false, why: 'redis' };
    const stream = await prisma.liveStream.findFirst({
        where: liveStreamWhere(ref),
        select: { id: true, streamId: true, userId: true },
    });
    if (!stream) return { ok: false, why: 'not_live' };
    if (stream.userId !== userId) return { ok: false, why: 'not_host' };
    const streamIdKey = stream.streamId || stream.id;
    await redis.set(hostAwayKey(streamIdKey), JSON.stringify({ userId, since: now }), {
        EX: Math.ceil(graceMs / 1000),
    });
    return { ok: true, streamIdKey, graceMs };
};

/** True while the host of this live is inside the away grace. Fails closed (false) without Redis. */
export const isHostAway = async (streamIdKey, redis = redisClient) => {
    if (!streamIdKey || !redis?.isOpen) return false;
    try {
        return Boolean(await redis.get(hostAwayKey(streamIdKey)));
    } catch {
        return false;
    }
};

/** End the grace (host is back). Returns true when a grace was running. */
export const clearHostAway = async (streamIdKey, redis = redisClient) => {
    if (!streamIdKey || !redis?.isOpen) return false;
    try {
        return (await redis.del(hostAwayKey(streamIdKey))) > 0;
    } catch {
        return false;
    }
};

/**
 * Which of these lives have their host away (one MGET). Without Redis nothing is hidden.
 * @param {string[]} streamIdKeys
 * @returns {Promise<Set<string>>}
 */
export const awayStreamIds = async (streamIdKeys, redis = redisClient) => {
    const keys = (streamIdKeys || []).filter(Boolean).map(String);
    if (!keys.length || !redis?.isOpen) return new Set();
    try {
        const vals = await redis.mGet(keys.map(hostAwayKey));
        return new Set(keys.filter((_, i) => vals[i]));
    } catch {
        return new Set();
    }
};
