/**
 * Party room seat rules: a pure state machine (no I/O), so every rule is unit-tested and the store
 * can apply it atomically (read state → apply → compare-and-set, partyStore.js).
 * Product rules: ol-node-rest docs/context/PARTY_ROOM_PLAN.md (R1–R11).
 *
 *   seat 1      host, always; never moves.
 *   seats 2–4   timed seats (time counts toward rewards; Phase 2).
 *   seats 5–12  normal seats.
 *   No seat without approval: a listener REQUESTs (or is INVITEd); host/room admin APPROVEs; the
 *   user lands on the lowest free seat of 2–12. Once seated, MOVE to any free seat needs no approval.
 *
 * State (JSON, one Redis key per room):
 *   { v, hostId, seats: [seat|null ×12] (index 0 = seat 1), queue: [{userId, at}], invites: {userId: expiresAtMs} }
 *   seat = { userId, since, selfMuted, hostMuted, hostMutedUntil, away, awaySince }
 *
 * apply(state, action, ctx) → { ok, code?, state, effects, changed }. The caller saves when `changed`
 * (a refusal can still change state, e.g. a stale request is dropped).
 * The input state is never mutated. `ctx` carries facts the service looked up first:
 *   now, actorId, actorRole ('HOST' | 'ADMIN' | 'USER' | 'SYSTEM'), targetIsAdmin, restricted (target's
 *   LIVE_AUDIO_MUTE), targetPresent (target still in the room).
 */

export const PARTY_SEAT_COUNT = 12;
export const HOST_SEAT = 1;
export const TIMED_SEATS = Object.freeze([2, 3, 4]);
export const FIRST_GUEST_SEAT = 2;
export const QUEUE_MAX = 100;
export const INVITE_TTL_MS = 5 * 60 * 1000;
export const HOST_MUTE_MS = 30 * 60 * 1000;

export const SEAT_CODES = Object.freeze({
    NOT_AUTHORIZED: 'NOT_AUTHORIZED',
    ALREADY_SEATED: 'ALREADY_SEATED',
    NOT_SEATED: 'NOT_SEATED',
    NOT_IN_QUEUE: 'NOT_IN_QUEUE',
    QUEUE_FULL: 'QUEUE_FULL',
    NO_FREE_SEAT: 'NO_FREE_SEAT',
    SEAT_TAKEN: 'SEAT_TAKEN',
    SEAT_RESERVED: 'SEAT_RESERVED',
    INVALID_SEAT: 'INVALID_SEAT',
    NO_INVITE: 'NO_INVITE',
    AUDIO_RESTRICTED: 'AUDIO_RESTRICTED',
    HOST_MUTED: 'HOST_MUTED',
    TARGET_LEFT: 'TARGET_LEFT',
    INVALID_ACTION: 'INVALID_ACTION',
});

export const isTimedSeat = (seat) => TIMED_SEATS.includes(seat);

export const createPartyState = ({ hostId, now }) => {
    const seats = Array(PARTY_SEAT_COUNT).fill(null);
    seats[HOST_SEAT - 1] = newSeat(hostId, now);
    return { v: 1, hostId, seats, queue: [], invites: {} };
};

const newSeat = (userId, now) => ({
    userId,
    since: now,
    selfMuted: false,
    hostMuted: false,
    hostMutedUntil: null,
    away: false,
    awaySince: null,
});

/** 1-based seat number of `userId`, or 0. */
export const seatOf = (state, userId) => {
    if (!userId) return 0;
    const i = state.seats.findIndex((s) => s && s.userId === userId);
    return i === -1 ? 0 : i + 1;
};

/** Lowest free seat of 2–12, or 0. */
export const lowestFreeSeat = (state) => {
    for (let n = FIRST_GUEST_SEAT; n <= PARTY_SEAT_COUNT; n++) {
        if (!state.seats[n - 1]) return n;
    }
    return 0;
};

export const seatedUserIds = (state) => state.seats.filter(Boolean).map((s) => s.userId);

const fail = (code) => ({ ok: false, code, changed: false });
const unchanged = (state) => ({ ok: true, state, effects: [], changed: false });

const isStaff = (ctx) => ctx.actorRole === 'HOST' || ctx.actorRole === 'ADMIN' || ctx.actorRole === 'SYSTEM';

/** Only the host acts on a room admin (or on the host); an admin can't act on another admin. */
const staffMayActOn = (state, ctx, targetId) => {
    if (!isStaff(ctx)) return false;
    if (targetId === state.hostId) return ctx.actorRole === 'HOST' || ctx.actorRole === 'SYSTEM';
    if (ctx.actorRole === 'ADMIN' && ctx.targetIsAdmin && targetId !== ctx.actorId) return false;
    return true;
};

const clone = (state) => ({
    ...state,
    seats: state.seats.map((s) => (s ? { ...s } : null)),
    queue: state.queue.map((q) => ({ ...q })),
    invites: { ...state.invites },
});

const pruneInvites = (s, now) => {
    for (const [uid, exp] of Object.entries(s.invites)) {
        if (!(exp > now)) delete s.invites[uid];
    }
};

const dropFromQueue = (s, userId) => {
    const before = s.queue.length;
    s.queue = s.queue.filter((q) => q.userId !== userId);
    return s.queue.length !== before;
};

const seatUser = (s, userId, seat, now, effects, via) => {
    s.seats[seat - 1] = newSeat(userId, now);
    dropFromQueue(s, userId);
    delete s.invites[userId];
    effects.push({ type: 'SEATED', userId, seat, via });
};

const freeSeat = (s, seat, effects, reason) => {
    const occupant = s.seats[seat - 1];
    s.seats[seat - 1] = null;
    effects.push({ type: 'UNSEATED', userId: occupant.userId, seat, reason });
};

const done = (s, effects) => {
    s.v += 1;
    return { ok: true, state: s, effects, changed: true };
};

/**
 * The action is refused, but the state still changed and must be saved (e.g. APPROVE of a user who
 * already left: the stale request is dropped). The store saves whenever `changed` is true.
 */
const refusedWithChange = (s, effects, code) => ({ ...done(s, effects), ok: false, code });

/**
 * @param {object} state
 * @param {{type: string, userId?: string, targetId?: string, seat?: number, muted?: boolean, awaySince?: number}} action
 * @param {object} ctx
 */
export const applySeatAction = (state, action, ctx) => {
    const now = ctx.now;
    const s = clone(state);
    // Expired invites go on any write; on their own they never count as a change.
    pruneInvites(s, now);
    const effects = [];
    const actorId = ctx.actorId;

    switch (action.type) {
        // ---- listener side ----
        case 'REQUEST': {
            const uid = actorId;
            if (uid === s.hostId || seatOf(s, uid)) return fail(SEAT_CODES.ALREADY_SEATED);
            if (ctx.restricted) return fail(SEAT_CODES.AUDIO_RESTRICTED);
            if (s.queue.some((q) => q.userId === uid)) return unchanged(state);
            if (s.queue.length >= QUEUE_MAX) return fail(SEAT_CODES.QUEUE_FULL);
            s.queue.push({ userId: uid, at: now });
            effects.push({ type: 'QUEUE_CHANGED', userId: uid, change: 'ADDED', isAdminRequest: Boolean(ctx.actorIsAdmin) });
            return done(s, effects);
        }
        case 'CANCEL_REQUEST': {
            if (!dropFromQueue(s, actorId)) return unchanged(state);
            effects.push({ type: 'QUEUE_CHANGED', userId: actorId, change: 'REMOVED' });
            return done(s, effects);
        }
        case 'ACCEPT_INVITE': {
            const uid = actorId;
            if (seatOf(s, uid)) return fail(SEAT_CODES.ALREADY_SEATED);
            if (!(state.invites[uid] > now)) return fail(SEAT_CODES.NO_INVITE);
            if (ctx.restricted) return fail(SEAT_CODES.AUDIO_RESTRICTED);
            const seat = lowestFreeSeat(s);
            if (!seat) return fail(SEAT_CODES.NO_FREE_SEAT);
            seatUser(s, uid, seat, now, effects, 'INVITE');
            return done(s, effects);
        }
        case 'DECLINE_INVITE': {
            if (!(actorId in state.invites)) return unchanged(state);
            delete s.invites[actorId];
            effects.push({ type: 'INVITE_DECLINED', userId: actorId });
            return done(s, effects);
        }

        // ---- seated user ----
        case 'MOVE': {
            const from = seatOf(s, actorId);
            if (!from) return fail(SEAT_CODES.NOT_SEATED);
            if (from === HOST_SEAT) return fail(SEAT_CODES.SEAT_RESERVED);
            const to = Number(action.seat);
            if (!Number.isInteger(to) || to < 1 || to > PARTY_SEAT_COUNT) return fail(SEAT_CODES.INVALID_SEAT);
            if (to === HOST_SEAT) return fail(SEAT_CODES.SEAT_RESERVED);
            if (to === from) return unchanged(state);
            if (s.seats[to - 1]) return fail(SEAT_CODES.SEAT_TAKEN);
            s.seats[to - 1] = s.seats[from - 1]; // keeps mute flags; `since` restarts for the new seat
            s.seats[to - 1].since = now;
            s.seats[from - 1] = null;
            effects.push({ type: 'MOVED', userId: actorId, from, to });
            return done(s, effects);
        }
        case 'LEAVE': {
            const seat = seatOf(s, actorId);
            if (!seat) return fail(SEAT_CODES.NOT_SEATED);
            if (seat === HOST_SEAT) return fail(SEAT_CODES.SEAT_RESERVED);
            freeSeat(s, seat, effects, 'LEFT');
            return done(s, effects);
        }
        case 'SELF_MUTE': {
            const seat = seatOf(s, actorId);
            if (!seat) return fail(SEAT_CODES.NOT_SEATED);
            const cur = s.seats[seat - 1];
            const muted = Boolean(action.muted);
            if (!muted) {
                if (ctx.restricted) return fail(SEAT_CODES.AUDIO_RESTRICTED);
                if (cur.hostMuted) {
                    // A host mute that has run out (30 min) is lifted here too, as in live.
                    if (!(cur.hostMutedUntil && cur.hostMutedUntil <= now)) return fail(SEAT_CODES.HOST_MUTED);
                    cur.hostMuted = false;
                    cur.hostMutedUntil = null;
                }
            }
            const before = state.seats[seat - 1];
            if (before.selfMuted === muted && before.hostMuted === cur.hostMuted) return unchanged(state);
            cur.selfMuted = muted;
            effects.push({ type: 'MUTE_CHANGED', userId: actorId, seat, selfMuted: cur.selfMuted, hostMuted: cur.hostMuted });
            return done(s, effects);
        }

        // ---- host / room admin ----
        case 'APPROVE': {
            const tid = action.targetId;
            if (!staffMayActOn(s, ctx, tid)) return fail(SEAT_CODES.NOT_AUTHORIZED);
            if (seatOf(s, tid)) {
                if (dropFromQueue(s, tid)) {
                    effects.push({ type: 'QUEUE_CHANGED', userId: tid, change: 'REMOVED' });
                    return refusedWithChange(s, effects, SEAT_CODES.ALREADY_SEATED);
                }
                return fail(SEAT_CODES.ALREADY_SEATED);
            }
            if (!s.queue.some((q) => q.userId === tid)) return fail(SEAT_CODES.NOT_IN_QUEUE);
            if (ctx.targetPresent === false || ctx.restricted) {
                dropFromQueue(s, tid);
                effects.push({ type: 'QUEUE_CHANGED', userId: tid, change: 'REMOVED' });
                return refusedWithChange(s, effects, ctx.restricted ? SEAT_CODES.AUDIO_RESTRICTED : SEAT_CODES.TARGET_LEFT);
            }
            const seat = lowestFreeSeat(s);
            if (!seat) return fail(SEAT_CODES.NO_FREE_SEAT); // request stays queued (plan D1)
            seatUser(s, tid, seat, now, effects, 'APPROVE');
            return done(s, effects);
        }
        case 'REJECT': {
            const tid = action.targetId;
            if (!staffMayActOn(s, ctx, tid)) return fail(SEAT_CODES.NOT_AUTHORIZED);
            if (!dropFromQueue(s, tid)) return fail(SEAT_CODES.NOT_IN_QUEUE);
            effects.push({ type: 'QUEUE_CHANGED', userId: tid, change: 'REMOVED' });
            effects.push({ type: 'REQUEST_REJECTED', userId: tid });
            return done(s, effects);
        }
        case 'INVITE': {
            const tid = action.targetId;
            if (!staffMayActOn(s, ctx, tid) || tid === s.hostId) return fail(SEAT_CODES.NOT_AUTHORIZED);
            if (seatOf(s, tid)) return fail(SEAT_CODES.ALREADY_SEATED);
            if (ctx.restricted) return fail(SEAT_CODES.AUDIO_RESTRICTED);
            if (ctx.targetPresent === false) return fail(SEAT_CODES.TARGET_LEFT);
            s.invites[tid] = now + INVITE_TTL_MS;
            effects.push({ type: 'INVITE_SENT', userId: tid, inviterId: actorId, expiresAt: s.invites[tid] });
            return done(s, effects);
        }
        case 'REMOVE': {
            const tid = action.targetId;
            const seat = seatOf(s, tid);
            if (!seat) return fail(SEAT_CODES.NOT_SEATED);
            if (seat === HOST_SEAT) return fail(SEAT_CODES.SEAT_RESERVED);
            if (!staffMayActOn(s, ctx, tid)) return fail(SEAT_CODES.NOT_AUTHORIZED);
            freeSeat(s, seat, effects, 'REMOVED');
            return done(s, effects);
        }
        case 'HOST_MUTE': {
            const tid = action.targetId;
            const seat = seatOf(s, tid);
            if (!seat) return fail(SEAT_CODES.NOT_SEATED);
            if (!staffMayActOn(s, ctx, tid)) return fail(SEAT_CODES.NOT_AUTHORIZED);
            const cur = s.seats[seat - 1];
            const muted = Boolean(action.muted);
            if (!muted && ctx.restricted) return fail(SEAT_CODES.AUDIO_RESTRICTED);
            if (cur.hostMuted === muted) return unchanged(state);
            cur.hostMuted = muted;
            cur.hostMutedUntil = muted ? now + HOST_MUTE_MS : null;
            effects.push({ type: 'MUTE_CHANGED', userId: tid, seat, selfMuted: cur.selfMuted, hostMuted: cur.hostMuted, by: actorId });
            return done(s, effects);
        }

        // ---- system (timers, connection tracking, kicks) ----
        case 'HOST_MUTE_EXPIRE': {
            const seat = seatOf(s, action.targetId);
            const cur = seat ? s.seats[seat - 1] : null;
            if (!cur || !cur.hostMuted || !(cur.hostMutedUntil <= now)) return unchanged(state);
            cur.hostMuted = false;
            cur.hostMutedUntil = null;
            effects.push({ type: 'MUTE_CHANGED', userId: cur.userId, seat, selfMuted: cur.selfMuted, hostMuted: false });
            return done(s, effects);
        }
        case 'AWAY': {
            const seat = seatOf(s, action.targetId);
            if (!seat) return unchanged(state);
            const cur = s.seats[seat - 1];
            if (cur.away) return unchanged(state);
            cur.away = true;
            cur.awaySince = now;
            effects.push({ type: 'AWAY', userId: cur.userId, seat, awaySince: now });
            return done(s, effects);
        }
        case 'BACK': {
            const seat = seatOf(s, action.targetId);
            if (!seat) return unchanged(state);
            const cur = s.seats[seat - 1];
            if (!cur.away) return unchanged(state);
            cur.away = false;
            cur.awaySince = null;
            effects.push({ type: 'BACK', userId: cur.userId, seat });
            return done(s, effects);
        }
        case 'GRACE_EXPIRE': {
            // Frees the seat only if the user is still away since the same moment (a later
            // reconnect/disconnect cycle scheduled its own timer).
            const seat = seatOf(s, action.targetId);
            if (!seat || seat === HOST_SEAT) return unchanged(state);
            const cur = s.seats[seat - 1];
            if (!cur.away || (action.awaySince != null && cur.awaySince !== action.awaySince)) return unchanged(state);
            freeSeat(s, seat, effects, 'DISCONNECTED');
            return done(s, effects);
        }
        case 'LEAVE_ROOM':
        case 'KICKED': {
            // The user left the room on purpose (or was kicked): seat, request and invite all go.
            const tid = action.targetId;
            const seat = seatOf(s, tid);
            let changed = false;
            if (seat && seat !== HOST_SEAT) {
                freeSeat(s, seat, effects, action.type === 'KICKED' ? 'KICKED' : 'LEFT_ROOM');
                changed = true;
            }
            if (dropFromQueue(s, tid)) {
                effects.push({ type: 'QUEUE_CHANGED', userId: tid, change: 'REMOVED' });
                changed = true;
            }
            if (tid in s.invites) {
                delete s.invites[tid];
                changed = true;
            }
            return changed ? done(s, effects) : unchanged(state);
        }
        default:
            return fail(SEAT_CODES.INVALID_ACTION);
    }
};

/** Should the user be allowed to publish microphone audio right now (LiveKit permission)? */
export const mayPublish = (state, userId) => {
    const seat = seatOf(state, userId);
    if (!seat) return false;
    return !state.seats[seat - 1].hostMuted;
};
