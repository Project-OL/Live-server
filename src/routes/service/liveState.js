import prisma from '../../config/prisma.js';
import { client as redisClient } from '../../config/redis.js';
import { cfgMode } from '../../utils/liveCfg.js';
import { hostBgKey } from './hostBackgroundEnd.js';
import { disconnectReasonName, isAbnormalLeave } from '../../services/livekitEvents.service.js';

/**
 * LIVE-71: what the host is doing, told to viewers as one `live_state` socket message
 * (2026-12-15 fixing sheet, B-1 / B-2).
 *
 * Viewers used to guess from LiveKit's connection rating, which also drops for a camera restart
 * (minimize / restore), a start-up ramp, or a 0.4 s loss burst, so "Host's network is unstable"
 * showed when nothing was wrong with the network. The server knows more:
 *
 *   state         from                                                     priority
 *   away          LIVE-70 host background report (stream:host_bg)          1
 *   camera_off    toggle_camera_state (stream:camera_off_at)               2
 *   switching     host_switching { phase: 'start' } from the host's app    3 (clears itself after 5 s)
 *   reconnecting  LiveKit webhook: the host left LiveKit abnormally,       4 (only after 3 s)
 *                 not back yet
 *   host_weak     host_net { state: 'weak' } from the host's app (its own  5 (clears after 30 s
 *                 upload measured over 10 s, not LiveKit's rating)            without a refresh)
 *   live          none of the above
 *   ended         any stream_ended (sent with it, see broadcastToStream)
 *
 * Payload: { streamId, state, since, reason? } — `since` = server ms of the change. Sent to the room
 * on every change (checked on each report and on every 5 s heartbeat sweep) and to each viewer
 * who joins. A new event name: the shipped app treats an unknown `host_network` state as "ok", and
 * ignores unknown events.
 *
 * Switch: LIVE_STATE_MODE = off | log | enforce (default enforce); Redis live:cfg:live_state_mode
 * overrides it without a restart. Party rooms (audio only) are skipped.
 *
 * Redis:
 *   stream:host_switching:<id>   '1'          EX 5 s
 *   stream:host_net:<id>         'weak'       EX 30 s (refreshed by the app every 10 s while weak)
 *   stream:host_lk_left:<id>     JSON { at, reason }  EX 600 s, deleted when the host rejoins LiveKit
 *   live:state:<id>              last state sent      EX 6 h
 */
export const LIVE_STATE_EVENT = 'live_state';
const MODE_KEY = 'live:cfg:live_state_mode';
export const SWITCHING_TTL_SEC = 5;
export const HOST_NET_TTL_SEC = 30;
export const RECONNECT_SHOW_AFTER_MS = 3000;
const LAST_TTL_SEC = 6 * 3600;
const LK_LEFT_TTL_SEC = 600;

export const switchingKey = (id) => `stream:host_switching:${id}`;
export const hostNetKey = (id) => `stream:host_net:${id}`;
export const lkLeftKey = (id) => `stream:host_lk_left:${id}`;
export const lastStateKey = (id) => `live:state:${id}`;
const cameraOffKey = (id) => `stream:camera_off_at:${id}`;

export const liveStateMode = (opts) => cfgMode(MODE_KEY, 'LIVE_STATE_MODE', 'enforce', opts);

/**
 * The state from stored facts. Pure: `facts` = { bg, cameraOff, switching, lkLeft, net } as read
 * from Redis (strings or null).
 */
export const stateFromFacts = (facts, now = Date.now()) => {
    if (facts.bg) return { state: 'away', reason: 'host_background' };
    if (facts.cameraOff) return { state: 'camera_off' };
    if (facts.switching) return { state: 'switching' };
    if (facts.lkLeft) {
        let rec = null;
        try {
            rec = JSON.parse(facts.lkLeft);
        } catch {
            rec = null;
        }
        const at = Number(rec?.at);
        if (Number.isFinite(at) && now - at >= RECONNECT_SHOW_AFTER_MS) {
            return { state: 'reconnecting', ...(rec?.reason ? { reason: String(rec.reason) } : {}) };
        }
    }
    if (facts.net === 'weak') return { state: 'host_weak' };
    return { state: 'live' };
};

const readFacts = async (redis, id) => {
    const [bg, cameraOff, switching, lkLeft, net] = await redis.mGet([
        hostBgKey(id), cameraOffKey(id), switchingKey(id), lkLeftKey(id), hostNetKey(id),
    ]);
    return { bg, cameraOff, switching, lkLeft, net };
};

/** Current state payload for one stream (no send). Null without Redis. */
export const currentLiveState = async (streamIdKey, { redis = redisClient, now = Date.now() } = {}) => {
    if (!streamIdKey || !redis?.isOpen) return null;
    const s = stateFromFacts(await readFacts(redis, streamIdKey), now);
    let since = now;
    try {
        const last = JSON.parse((await redis.get(lastStateKey(streamIdKey))) || 'null');
        if (last?.state === s.state && Number.isFinite(Number(last.since))) since = Number(last.since);
    } catch {
        /* since = now */
    }
    return { streamId: streamIdKey, ...s, since };
};

/** The state for one joining viewer, or null when the switch is off. */
export const liveStateForJoin = async (streamIdKey, opts = {}) => {
    if ((await liveStateMode(opts)) === 'off') return null;
    return currentLiveState(streamIdKey, opts);
};

const defaultBroadcast = async (id, event, payload) => {
    // Loaded lazily: socket-live-service imports this module.
    const { broadcastToStream } = await import('./socket-live-service.js');
    broadcastToStream(id, event, payload);
};

/**
 * Work out the state and send it to the room if it changed. Never throws.
 * @returns {Promise<string|null>} the state sent, or null (no change / off / error).
 */
export const publishLiveState = async (streamIdKey, deps = {}) => {
    const redis = deps.redis || redisClient;
    const now = deps.now ?? Date.now();
    try {
        if (!streamIdKey || !redis?.isOpen) return null;
        const mode = await liveStateMode({ redis, now });
        if (mode === 'off') return null;
        const s = stateFromFacts(await readFacts(redis, streamIdKey), now);
        let prev = null;
        try {
            prev = JSON.parse((await redis.get(lastStateKey(streamIdKey))) || 'null');
        } catch {
            prev = null;
        }
        if (prev?.state === s.state) return null;
        // Two reports at the same moment may both send the same state: harmless for the app.
        await redis.set(lastStateKey(streamIdKey), JSON.stringify({ state: s.state, since: now }), { EX: LAST_TTL_SEC });
        // A stream seen for the first time that is simply live: nothing to tell anyone.
        if (!prev && s.state === 'live') return null;
        const payload = { streamId: streamIdKey, ...s, since: now };
        console.log(`[Live State] mode=${mode} ${streamIdKey} ${prev?.state || 'none'} -> ${s.state}${s.reason ? ` (${s.reason})` : ''}`);
        if (mode === 'enforce') await (deps.broadcast || defaultBroadcast)(streamIdKey, LIVE_STATE_EVENT, payload);
        return s.state;
    } catch (err) {
        console.warn('[Live State] publish failed:', err.message);
        return null;
    }
};

/** The `ended` state that goes out with every stream_ended. Never throws. */
export const endedPayload = (streamIdKey, data) => ({
    streamId: streamIdKey,
    state: 'ended',
    since: Date.now(),
    ...(data?.reason ? { reason: String(data.reason) } : {}),
    ...(data?.message ? { message: String(data.message) } : {}),
});

/** The host's socket is the host of `streamId`; returns the stream key or null. */
const hostStreamKey = async (socket, userId, streamId, db) => {
    if (!userId || !streamId) return null;
    if (socket?.data?.isHost && String(socket.data.streamId) === String(streamId)) return String(streamId);
    const stream = await db.liveStream.findFirst({
        where: { OR: [{ streamId: String(streamId) }, { id: String(streamId) }], isLive: true },
        select: { id: true, streamId: true, userId: true, roomType: true },
    });
    if (!stream || stream.userId !== userId || stream.roomType === 'PARTY') return null;
    return stream.streamId || stream.id;
};

/** host_switching { streamId, phase: 'start' | 'end' } from the host's app (minimize / restore). */
export const handleHostSwitching = async (socket, userId, data, deps = {}) => {
    const redis = deps.redis || redisClient;
    try {
        const phase = String(data?.phase || '').toLowerCase();
        if (!['start', 'end'].includes(phase) || !redis?.isOpen) return false;
        const id = await hostStreamKey(socket, userId, data?.streamId, deps.prisma || prisma);
        if (!id) return false;
        if (phase === 'start') await redis.set(switchingKey(id), '1', { EX: SWITCHING_TTL_SEC });
        else await redis.del(switchingKey(id));
        await publishLiveState(id, deps);
        return true;
    } catch (err) {
        console.warn('[Live State] host_switching failed:', err.message);
        return false;
    }
};

/** host_net { streamId, state: 'weak' | 'ok' } from the host's app (its own upload, window rule). */
export const handleHostNet = async (socket, userId, data, deps = {}) => {
    const redis = deps.redis || redisClient;
    try {
        const state = String(data?.state || '').toLowerCase();
        if (!['weak', 'ok'].includes(state) || !redis?.isOpen) return false;
        const id = await hostStreamKey(socket, userId, data?.streamId, deps.prisma || prisma);
        if (!id) return false;
        if (state === 'weak') await redis.set(hostNetKey(id), 'weak', { EX: HOST_NET_TTL_SEC });
        else await redis.del(hostNetKey(id));
        await publishLiveState(id, deps);
        return true;
    } catch (err) {
        console.warn('[Live State] host_net failed:', err.message);
        return false;
    }
};

// room -> { hostId, roomType, at }: LiveKit join/leave webhooks fire for every viewer too.
const roomHosts = new Map();
const ROOM_HOST_TTL_MS = 60_000;
const hostOfRoom = async (room, db, now) => {
    const hit = roomHosts.get(room);
    if (hit && now - hit.at < ROOM_HOST_TTL_MS) return hit;
    const stream = await db.liveStream.findFirst({
        where: { streamId: room, isLive: true },
        select: { userId: true, roomType: true },
    });
    const rec = { hostId: stream?.userId || null, roomType: stream?.roomType || null, at: now };
    roomHosts.set(room, rec);
    if (roomHosts.size > 5000) roomHosts.clear();
    return rec;
};

/**
 * The host is in LiveKit: drop a left-LiveKit marker and publish the change. Called by the
 * participant_joined webhook and by the heartbeat sweep's presence check, so a lost webhook
 * (Live-server restarting, a failed delivery) can't leave a live "reconnecting" and hidden
 * from the list for the marker's 10 min. Returns true when a marker was removed. Never throws.
 */
export const clearHostLkLeft = async (room, deps = {}) => {
    const redis = deps.redis || redisClient;
    try {
        if (!room || !redis?.isOpen) return false;
        const removed = await redis.del(lkLeftKey(room));
        if (removed) await publishLiveState(room, deps);
        return removed > 0;
    } catch (err) {
        console.warn('[Live State] clear left-LiveKit marker failed:', err.message);
        return false;
    }
};

/** LiveKit webhook: the host left LiveKit abnormally / rejoined. Never throws. */
export const handleLivekitStateEvent = async (event, deps = {}) => {
    const redis = deps.redis || redisClient;
    const now = deps.now ?? Date.now();
    try {
        const type = event?.event;
        const room = event?.room?.name;
        const identity = event?.participant?.identity;
        if (!room || !identity || !redis?.isOpen) return null;
        if (type !== 'participant_left' && type !== 'participant_joined') return null;
        const host = await hostOfRoom(room, deps.prisma || prisma, now);
        if (!host.hostId || host.hostId !== identity || host.roomType === 'PARTY') return null;
        if (type === 'participant_joined') {
            await clearHostLkLeft(room, { ...deps, redis });
            return 'joined';
        }
        const reason = disconnectReasonName(event.participant?.disconnectReason);
        if (!isAbnormalLeave(reason)) return null;
        await redis.set(lkLeftKey(room), JSON.stringify({ at: now, reason }), { EX: LK_LEFT_TTL_SEC });
        // Shown only after RECONNECT_SHOW_AFTER_MS: the next heartbeat sweep publishes it.
        return 'left';
    } catch (err) {
        console.warn('[Live State] webhook failed:', err.message);
        return null;
    }
};

export const _resetRoomHosts = () => roomHosts.clear();
