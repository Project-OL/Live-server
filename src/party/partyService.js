import { client as redisClient } from '../config/redis.js';
import { partyStore as defaultStore } from './partyStore.js';
import { isTimedSeat, mayPublish, seatOf, HOST_SEAT, PARTY_SEAT_COUNT, SEAT_CODES } from './partyRules.js';
import { setPartyPermission, generatePartyToken, listPartyParticipants } from './partyLivekit.js';
import { partyAccrual as defaultAccrual } from './partyAccrual.js';

/**
 * Party rooms: orchestration around the seat rules (partyRules.js) and store (partyStore.js).
 *   1. look up the facts the rules need (host/admin, restrictions, presence),
 *   2. apply the action atomically,
 *   3. run the effects: LiveKit permissions, socket events, durable timers.
 * Effects are idempotent; anything that fails is repaired by reconcile() (leader loop).
 *
 * Socket events (server → client):
 *   party_seats            room       { streamId, seatVersion, seats[12] }   full snapshot on every seat change
 *   party_queue            host+admins { streamId, requests[] }
 *   party_seated           user       { streamId, seat }
 *   party_unseated         user       { streamId, seat, reason }
 *   party_request_rejected user       { streamId }
 *   party_invite_received  user       { streamId, inviterName, expiresAt }
 *   party_invite_declined  host+admins { streamId, userId, name }
 *
 * Redis: party:conns:<sid> HASH userId -> open sockets in the room (multi-device presence).
 */
export const PARTY_ROOM_TYPE = 'PARTY';
export const VIDEO_ROOM_TYPE = 'VIDEO';
export const partyEnabled = (env = process.env) => String(env.PARTY_ROOMS_ENABLED || '').toLowerCase() === 'true';
export const PARTY_SEAT_GRACE_MS = Number(process.env.PARTY_SEAT_GRACE_MS || 30_000);

export const GRACE_TIMER = 'party_seat_grace';
export const MUTE_TIMER = 'party_host_mute';
/** ol-node-rest admin seat actions (adminParty.service.ts ZADDs these as due deadlines). */
export const ADMIN_TIMER = 'party_admin';
export const connsKey = (sid) => `party:conns:${sid}`;
/** HASH userId -> consecutive reconcile passes a seated user was missing from LiveKit. */
export const lkMissKey = (sid) => `party:lk_miss:${sid}`;
export const LK_MISS_PASSES = 3;
/** SET of stream ids with party state (the reconciler finds rooms whose stream ended elsewhere). */
export const PARTY_LIVE_SET = 'party:live';

const SEAT_EVENT_TYPES = new Set(['SEATED', 'UNSEATED', 'MOVED', 'MUTE_CHANGED', 'AWAY', 'BACK']);

const defaultDeps = () => {
    const lazyLive = () => import('../routes/service/serviceLive.js');
    const lazySocket = () => import('../routes/service/socket-live-service.js');
    const lazyMsg = () => import('../routes/service/serviceMessage.js');
    const lazyAdmin = () => import('../routes/service/serviceAdmin.js');
    const lazyCluster = () => import('../services/cluster.service.js');
    return {
        store: defaultStore,
        redis: redisClient,
        accrual: defaultAccrual,
        now: () => Date.now(),
        lookups: {
            isRoomAdmin: async (sid, userId, hostId) => (await lazyLive()).isStreamAdminService({ streamId: sid, userId, hostUserId: hostId }),
            adminIds: async (sid, hostId) => (await lazyLive()).getStreamAdminsService({ streamId: sid, hostUserId: hostId }),
            isRestricted: async (userId) => Boolean(await (await lazyAdmin()).isUserRestrictedFast(userId, 'LIVE_AUDIO_MUTE')),
            card: async (sid, userId) => {
                const { getUserPrivacyService } = await lazyLive();
                const p = await getUserPrivacyService({ userId });
                if (p?.isStealth) {
                    const alias = await (await lazyMsg()).getOrCreateSessionAlias(sid, userId);
                    return { userId: null, name: alias || 'Mystery User', avatarUrl: null, publicId: null, isMystery: true };
                }
                return { userId, name: p?.name || p?.username || 'User', avatarUrl: p?.avatarUrl || null, publicId: p?.publicId || null, isMystery: false };
            },
            /** Real card for host/admin eyes (requests): mystery users are named, as in live. */
            staffCard: async (userId) => {
                const p = await (await lazyLive()).getUserPrivacyService({ userId });
                return { userId, name: p?.name || p?.username || 'User', avatarUrl: p?.avatarUrl || null, publicId: p?.publicId || null };
            },
        },
        emit: {
            toRoom: async (sid, event, data) => (await lazySocket()).broadcastToStream(sid, event, data),
            toUser: async (userId, event, data) => (await lazySocket()).broadcastToStream(`user:${userId}`, event, data),
        },
        livekit: { setPermission: setPartyPermission, list: listPartyParticipants },
        timers: {
            schedule: async (...a) => (await lazyCluster()).scheduleDurable(...a),
            cancel: async (...a) => (await lazyCluster()).cancelDurable(...a),
        },
    };
};

export const createPartyService = (overrides = {}) => {
    const base = defaultDeps();
    const d = {
        ...base,
        ...overrides,
        lookups: { ...base.lookups, ...(overrides.lookups || {}) },
        emit: { ...base.emit, ...(overrides.emit || {}) },
        livekit: { ...base.livekit, ...(overrides.livekit || {}) },
        timers: { ...base.timers, ...(overrides.timers || {}) },
    };
    const log = overrides.log || console;

    // ---------- reads ----------

    /** Public seat snapshot: { seatVersion, seats: [12 × {seat, timed, isHost, empty, ...card, selfMuted, hostMuted, away}] }. */
    const buildSnapshot = async (sid, state) => {
        const seats = await Promise.all(
            Array.from({ length: PARTY_SEAT_COUNT }, async (_, i) => {
                const n = i + 1;
                const s = state.seats[i];
                const base = { seat: n, timed: isTimedSeat(n), isHost: n === HOST_SEAT };
                if (!s) return { ...base, empty: true };
                let card;
                try {
                    card = await d.lookups.card(sid, s.userId);
                } catch {
                    card = { userId: s.userId, name: 'User', avatarUrl: null, publicId: null, isMystery: false };
                }
                return {
                    ...base,
                    empty: false,
                    ...card,
                    selfMuted: s.selfMuted,
                    hostMuted: s.hostMuted,
                    hostMutedUntil: s.hostMutedUntil,
                    away: s.away,
                };
            })
        );
        return { streamId: sid, seatVersion: state.v, seats };
    };

    const queueFor = async (state) =>
        Promise.all(
            state.queue.map(async (q) => {
                let card;
                try {
                    card = await d.lookups.staffCard(q.userId);
                } catch {
                    card = { userId: q.userId, name: 'User', avatarUrl: null, publicId: null };
                }
                return { ...card, requestedAt: q.at };
            })
        );

    const staffIds = async (sid, state) => {
        let admins = [];
        try {
            admins = await d.lookups.adminIds(sid, state.hostId);
        } catch { /* host still gets it */ }
        return [...new Set([state.hostId, ...admins])];
    };

    const isPresent = async (sid, userId) => Number((await d.redis.hGet(connsKey(sid), userId)) || 0) > 0;

    // ---------- effects ----------

    const runEffects = async (sid, res) => {
        const { state, effects } = res;
        const jobs = [];
        let seatsChanged = false;
        let queueChanged = false;

        for (const e of effects) {
            if (SEAT_EVENT_TYPES.has(e.type)) seatsChanged = true;
            switch (e.type) {
                case 'SEATED':
                    jobs.push(d.livekit.setPermission(sid, e.userId, mayPublish(state, e.userId)));
                    jobs.push(d.emit.toUser(e.userId, 'party_seated', { streamId: sid, seat: e.seat }));
                    queueChanged = true;
                    break;
                case 'UNSEATED':
                    jobs.push(d.livekit.setPermission(sid, e.userId, false));
                    jobs.push(d.emit.toUser(e.userId, 'party_unseated', { streamId: sid, seat: e.seat, reason: e.reason }));
                    jobs.push(d.timers.cancel(GRACE_TIMER, `${sid}:${e.userId}`));
                    jobs.push(d.timers.cancel(MUTE_TIMER, `${sid}:${e.userId}`));
                    break;
                case 'MUTE_CHANGED':
                    jobs.push(d.livekit.setPermission(sid, e.userId, !e.hostMuted));
                    if (e.hostMuted) {
                        const until = state.seats[seatOf(state, e.userId) - 1]?.hostMutedUntil;
                        if (until) jobs.push(d.timers.schedule(MUTE_TIMER, `${sid}:${e.userId}`, until));
                    } else {
                        jobs.push(d.timers.cancel(MUTE_TIMER, `${sid}:${e.userId}`));
                    }
                    break;
                case 'AWAY':
                    jobs.push(d.timers.schedule(GRACE_TIMER, `${sid}:${e.userId}`, e.awaySince + PARTY_SEAT_GRACE_MS, { awaySince: e.awaySince }));
                    break;
                case 'BACK':
                    jobs.push(d.timers.cancel(GRACE_TIMER, `${sid}:${e.userId}`));
                    break;
                case 'QUEUE_CHANGED':
                    queueChanged = true;
                    break;
                case 'REQUEST_REJECTED':
                    jobs.push(d.emit.toUser(e.userId, 'party_request_rejected', { streamId: sid }));
                    break;
                case 'INVITE_SENT':
                    jobs.push(
                        (async () => {
                            const inviter = await d.lookups.staffCard(e.inviterId).catch(() => null);
                            await d.emit.toUser(e.userId, 'party_invite_received', {
                                streamId: sid,
                                inviterName: inviter?.name || 'Host',
                                expiresAt: e.expiresAt,
                            });
                        })()
                    );
                    break;
                case 'INVITE_DECLINED':
                    jobs.push(
                        (async () => {
                            const card = await d.lookups.card(sid, e.userId).catch(() => ({ name: 'User' }));
                            for (const id of await staffIds(sid, state)) {
                                await d.emit.toUser(id, 'party_invite_declined', { streamId: sid, userId: card.userId ?? null, name: card.name });
                            }
                        })()
                    );
                    break;
                default:
                    break;
            }
        }

        if (seatsChanged) jobs.push(buildSnapshot(sid, state).then((snap) => d.emit.toRoom(sid, 'party_seats', snap)));
        // Timed-seat time: close intervals the new seat state no longer allows (phase 2).
        jobs.push(d.accrual.onSeatEffects(sid, state, effects));
        if (queueChanged) {
            jobs.push(
                (async () => {
                    const requests = await queueFor(state);
                    for (const id of await staffIds(sid, state)) {
                        await d.emit.toUser(id, 'party_queue', { streamId: sid, requests });
                    }
                })()
            );
        }
        const settled = await Promise.allSettled(jobs);
        for (const s of settled) {
            if (s.status === 'rejected') log.warn?.(`[Party] effect failed in ${sid}: ${s.reason?.message || s.reason}`);
        }
    };

    // ---------- writes ----------

    const ACTOR_RESTRICTION_CHECK = new Set(['REQUEST', 'ACCEPT_INVITE']);
    const TARGET_ACTIONS = new Set(['APPROVE', 'REJECT', 'INVITE', 'REMOVE', 'HOST_MUTE']);

    const finish = async (sid, res) => {
        if (res.changed) await runEffects(sid, res);
        return { ok: res.ok, code: res.code, seatVersion: res.state?.v ?? null };
    };

    /**
     * A user's seat action (socket). `action.targetId` or `action.targetSeat` names the target of staff
     * actions (a seat number lets the host act on a mystery user, whose id is hidden).
     */
    const runUserAction = async (sid, actorId, action) => {
        if (!sid || !actorId) return { ok: false, code: SEAT_CODES.INVALID_ACTION };
        const state = await d.store.snapshot(sid);
        if (!state) return { ok: false, code: 'NOT_PARTY' };

        const act = { ...action };
        if (TARGET_ACTIONS.has(act.type) && !act.targetId && act.targetSeat) {
            act.targetId = state.seats[Number(act.targetSeat) - 1]?.userId;
        }
        if (TARGET_ACTIONS.has(act.type) && !act.targetId) return { ok: false, code: SEAT_CODES.INVALID_ACTION };

        const isHost = actorId === state.hostId;
        const actorIsAdmin = !isHost && (await d.lookups.isRoomAdmin(sid, actorId, state.hostId).catch(() => false));
        const ctx = {
            actorId,
            actorRole: isHost ? 'HOST' : actorIsAdmin ? 'ADMIN' : 'USER',
            actorIsAdmin,
        };

        if (act.targetId) {
            ctx.targetIsAdmin = act.targetId !== state.hostId && (await d.lookups.isRoomAdmin(sid, act.targetId, state.hostId).catch(() => false));
            if (act.type === 'APPROVE' || act.type === 'INVITE') ctx.targetPresent = await isPresent(sid, act.targetId);
            if (act.type === 'APPROVE' || act.type === 'INVITE' || (act.type === 'HOST_MUTE' && act.muted === false)) {
                ctx.restricted = await d.lookups.isRestricted(act.targetId).catch(() => false);
            }
        } else if (ACTOR_RESTRICTION_CHECK.has(act.type) || (act.type === 'SELF_MUTE' && act.muted === false)) {
            ctx.restricted = await d.lookups.isRestricted(actorId).catch(() => false);
        }

        return finish(sid, await d.store.update(sid, act, { ...ctx, now: d.now() }));
    };

    /** Timers, connection tracking, kicks. */
    const runSystemAction = async (sid, action) =>
        finish(sid, await d.store.update(sid, action, { actorId: null, actorRole: 'SYSTEM', now: d.now() }));

    /** LiveKit role for a token issued now (join / rejoin). */
    const tokenRole = async (sid, userId) => {
        const state = await d.store.snapshot(sid);
        if (!state) return 'LISTENER';
        if (userId === state.hostId) return 'HOST';
        return mayPublish(state, userId) ? 'SPEAKER' : 'LISTENER';
    };

    // ---------- lifecycle ----------

    return {
        buildSnapshot,
        runUserAction,
        runSystemAction,

        async startParty(sid, hostId) {
            const ok = await d.store.init(sid, hostId, d.now());
            if (ok) await d.redis.sAdd(PARTY_LIVE_SET, sid);
            return ok;
        },

        async endParty(sid) {
            await d.redis.sRem(PARTY_LIVE_SET, sid);
            await d.accrual.closeAll(sid).catch((err) => log.error?.(`[Party] closing seat time failed for ${sid}: ${err.message}`));
            const state = await d.store.destroy(sid);
            if (!state) return;
            await Promise.allSettled(
                state.seats.filter(Boolean).flatMap((s) => [
                    d.timers.cancel(GRACE_TIMER, `${sid}:${s.userId}`),
                    d.timers.cancel(MUTE_TIMER, `${sid}:${s.userId}`),
                ])
            );
        },

        async isParty(sid) {
            return Boolean(sid && (await d.redis.exists(`party:state:${sid}`)));
        },

        /** User ids on a seat right now (host included); null when the room has no party state. */
        async seatedUsers(sid) {
            const state = await d.store.snapshot(sid);
            return state ? state.seats.filter(Boolean).map((s) => s.userId) : null;
        },

        /** Snapshot for REST (room detail, join). Staff also get the request queue. */
        async roomView(sid, viewerId) {
            const state = await d.store.snapshot(sid);
            if (!state) return null;
            const view = await buildSnapshot(sid, state);
            const isStaff = viewerId === state.hostId || (await d.lookups.isRoomAdmin(sid, viewerId, state.hostId).catch(() => false));
            if (isStaff) view.requests = await queueFor(state);
            const mySeat = seatOf(state, viewerId);
            view.mySeat = mySeat || null;
            view.myRequestPending = state.queue.some((q) => q.userId === viewerId);
            view.myInvitePending = (state.invites[viewerId] || 0) > d.now();
            return view;
        },

        tokenRole,

        async token(sid, userId) {
            return generatePartyToken(sid, userId, await tokenRole(sid, userId));
        },

        // ---------- presence (sockets) ----------

        /** A socket of `userId` joined the room. */
        async onSocketJoin(sid, userId) {
            const n = await d.redis.hIncrBy(connsKey(sid), userId, 1);
            await d.redis.expire(connsKey(sid), 24 * 3600);
            if (Number(n) >= 1) await runSystemAction(sid, { type: 'BACK', targetId: userId });
        },

        /**
         * A socket of `userId` left. `intentional` = leave_stream (the user closed the room): with no
         * other device left, their seat/request/invite go at once. Otherwise (network drop) the seat is
         * kept for PARTY_SEAT_GRACE_MS.
         */
        async onSocketLeave(sid, userId, intentional, { countOnly = false } = {}) {
            let n = Number(await d.redis.hIncrBy(connsKey(sid), userId, -1));
            if (n < 0) {
                await d.redis.hSet(connsKey(sid), userId, '0');
                n = 0;
            }
            if (n > 0) return;
            await d.redis.hDel(connsKey(sid), userId);
            // Server shutdown: the close is ours and the client reconnects; keep the seat as it is
            // (the reconciler handles anyone who doesn't come back).
            if (countOnly) return;
            await runSystemAction(sid, { type: intentional ? 'LEAVE_ROOM' : 'AWAY', targetId: userId });
        },

        async onKicked(sid, userId) {
            await d.redis.hDel(connsKey(sid), userId);
            return runSystemAction(sid, { type: 'KICKED', targetId: userId });
        },

        // ---------- timers ----------

        async onGraceTimer(key, payload) {
            const i = key.lastIndexOf(':');
            return runSystemAction(key.slice(0, i), { type: 'GRACE_EXPIRE', targetId: key.slice(i + 1), awaySince: payload?.awaySince ?? null });
        },

        async onMuteTimer(key) {
            const i = key.lastIndexOf(':');
            return runSystemAction(key.slice(0, i), { type: 'HOST_MUTE_EXPIRE', targetId: key.slice(i + 1) });
        },

        /**
         * Admin panel seat action, queued by ol-node-rest as a due `party_admin` deadline (the shared
         * durable-timer ZSET), so it runs through the same rules, CAS and LiveKit effects as staff
         * actions. Payload { streamId, targetUserId, action: REMOVE | MUTE | UNMUTE, adminId }.
         */
        async onAdminAction(key, payload) {
            const sid = payload?.streamId;
            const targetId = payload?.targetUserId;
            if (!sid || !targetId) return null;
            const action = payload.action === 'REMOVE'
                ? { type: 'REMOVE', targetId }
                : payload.action === 'MUTE' || payload.action === 'UNMUTE'
                    ? { type: 'HOST_MUTE', targetId, muted: payload.action === 'MUTE' }
                    : null;
            if (!action) return null;
            const r = await runSystemAction(sid, action);
            log.log?.(`[Party] admin ${payload.adminId || '?'} ${payload.action} ${targetId} in ${sid}: ${r?.ok ? 'ok' : r?.code}`);
            return r;
        },

        // ---------- repair ----------

        /**
         * Make LiveKit match the seats (missed permission updates, a node crash mid-effect) and keep
         * seat presence honest when sockets missed a disconnect (a crashed node never runs its
         * disconnect handlers, so party:conns can over-count):
         *   seated, not in LiveKit, no socket            → away now (grace timer starts)
         *   seated, not in LiveKit, socket count > 0      → away after LK_MISS_PASSES passes in a row
         *   away, back in LiveKit                         → back (still in the audio, keeps the seat)
         * Called by the leader loop for each live party.
         */
        async reconcile(sid) {
            const state = await d.store.snapshot(sid);
            if (!state) return { fixed: 0 };
            const participants = await d.livekit.list(sid);
            // Timed-seat time follows LiveKit's view of the mics (null: nothing opens or grows).
            const accrual = await d.accrual.tick(sid, state, participants).catch((err) => {
                log.error?.(`[Party] seat time tick failed for ${sid}: ${err.message}`);
                return null;
            });
            if (!participants) return { fixed: 0, accrual };
            let fixed = 0;
            for (const [identity, p] of participants) {
                if (identity === state.hostId) continue;
                const should = mayPublish(state, identity);
                if (p.canPublish !== should || p.hidden === should) {
                    await d.livekit.setPermission(sid, identity, should);
                    fixed++;
                }
            }
            for (const s of state.seats) {
                if (!s || s.userId === state.hostId) continue;
                if (participants.has(s.userId)) {
                    await d.redis.hDel(lkMissKey(sid), s.userId);
                    if (s.away) {
                        await runSystemAction(sid, { type: 'BACK', targetId: s.userId });
                        fixed++;
                    }
                    continue;
                }
                if (s.away) continue;
                let goAway = !(await isPresent(sid, s.userId));
                if (!goAway) {
                    const misses = Number(await d.redis.hIncrBy(lkMissKey(sid), s.userId, 1));
                    await d.redis.expire(lkMissKey(sid), 3600);
                    goAway = misses >= LK_MISS_PASSES;
                }
                if (goAway) {
                    await d.redis.hDel(lkMissKey(sid), s.userId);
                    await runSystemAction(sid, { type: 'AWAY', targetId: s.userId });
                    fixed++;
                }
            }
            return { fixed, accrual };
        },
    };
};

export const partyService = createPartyService();
