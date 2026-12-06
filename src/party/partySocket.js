import { takeToken } from '../utils/tokenBucket.js';
import { partyService as defaultService } from './partyService.js';
import { PARTY_SEAT_COUNT } from './partyRules.js';

/**
 * Party seat events (client → server). Every event takes an optional ack callback and answers
 *   { success, code, seatVersion }
 * Without an ack, a refusal is sent as `party_error { event, code }` (the app ignores `error`).
 *
 *   party_request_seat   { streamId }                         ask for a seat (approval needed)
 *   party_cancel_request { streamId }
 *   party_accept_invite  { streamId }                         accept a host/admin invite
 *   party_decline_invite { streamId }
 *   party_move_seat      { streamId, seat }                   seated users: move to a free seat
 *   party_leave_seat     { streamId }
 *   party_self_mute      { streamId, muted }
 *   party_approve        { streamId, targetUserId }           host/admin
 *   party_reject         { streamId, targetUserId }           host/admin
 *   party_invite         { streamId, targetUserId }           host/admin
 *   party_remove         { streamId, targetUserId | targetSeat }      host/admin
 *   party_host_mute      { streamId, targetUserId | targetSeat, muted } host/admin
 *   party_state          { streamId }                         ack carries the room view (resync)
 *
 * Seat actions need the socket to be in that party room (join_stream). Validation and the
 * per-socket rate limit are always enforced here: party is new, so no shipped client depends on
 * the lenient LIVE-47/48 log modes.
 */
const ID_MAX = 100;
const isId = (v) => (typeof v === 'string' && v.length > 0 && v.length <= ID_MAX) || (typeof v === 'number' && Number.isFinite(v));
const isSeat = (v) => Number.isInteger(v) && v >= 1 && v <= PARTY_SEAT_COUNT;
const isBool = (v) => typeof v === 'boolean';

const target = (p) => (p.targetUserId != null ? { targetId: String(p.targetUserId) } : { targetSeat: p.targetSeat });
const hasTarget = (p) => (p.targetUserId != null ? isId(p.targetUserId) : isSeat(p.targetSeat));

/** event → [payload check, action builder] */
export const PARTY_EVENTS = {
    party_request_seat: [() => true, () => ({ type: 'REQUEST' })],
    party_cancel_request: [() => true, () => ({ type: 'CANCEL_REQUEST' })],
    party_accept_invite: [() => true, () => ({ type: 'ACCEPT_INVITE' })],
    party_decline_invite: [() => true, () => ({ type: 'DECLINE_INVITE' })],
    party_move_seat: [(p) => isSeat(p.seat), (p) => ({ type: 'MOVE', seat: p.seat })],
    party_leave_seat: [() => true, () => ({ type: 'LEAVE' })],
    party_self_mute: [(p) => isBool(p.muted), (p) => ({ type: 'SELF_MUTE', muted: p.muted })],
    party_approve: [(p) => isId(p.targetUserId), (p) => ({ type: 'APPROVE', targetId: String(p.targetUserId) })],
    party_reject: [(p) => isId(p.targetUserId), (p) => ({ type: 'REJECT', targetId: String(p.targetUserId) })],
    party_invite: [(p) => isId(p.targetUserId), (p) => ({ type: 'INVITE', targetId: String(p.targetUserId) })],
    party_remove: [hasTarget, (p) => ({ type: 'REMOVE', ...target(p) })],
    party_host_mute: [(p) => hasTarget(p) && isBool(p.muted), (p) => ({ type: 'HOST_MUTE', muted: p.muted, ...target(p) })],
};

/** Live audio-sheet events that make no sense in a party room (seats are party_* there). */
export const LIVE_SHEET_EVENTS = new Set([
    'invite_to_sheet', 'decline_sheet_invite', 'accept_sheet_invite', 'request_to_join_sheet',
    'accept_sheet_request', 'reject_sheet_request', 'toggle_sheet_mute', 'toggle_self_mute',
    'remove_from_sheet', 'leave_sheet', 'toggle_camera_state', 'toggle_mic_permission',
]);

/** Per socket: 20 burst, 5/s. Tapping seats is bursty but never this fast for a person. */
export const PARTY_RATE = [20, 5];

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Attach party handling to one socket. Returns hooks the live socket handlers call:
 *   onJoin(streamId)                 after join_stream
 *   onLeave(streamId)                on leave_stream (the user closed the room)
 *   onDisconnect(shuttingDown)       on disconnect
 */
export const attachPartySocket = (socket, userId, { service = defaultService, log = console } = {}) => {
    const bucket = {};
    socket.data = socket.data || {};

    const reply = (event, ack, res) => {
        const body = { success: Boolean(res.ok), code: res.code ?? null, seatVersion: res.seatVersion ?? null };
        if (typeof ack === 'function') {
            try { ack(body); } catch { /* client gone */ }
        } else if (!body.success) {
            socket.emit('party_error', { event, code: body.code });
        }
    };

    // Drop live audio-sheet events aimed at the party room this socket is in.
    socket.use((packet, next) => {
        const event = String(packet?.[0] ?? '');
        const payload = packet?.[1];
        const sid = socket.data.partyStreamId;
        if (sid && LIVE_SHEET_EVENTS.has(event) && isPlainObject(payload) && String(payload.streamId) === sid) {
            reply(event, packet[packet.length - 1], { ok: false, code: 'PARTY_ROOM' });
            return;
        }
        next();
    });

    const guard = (event, payload, ack) => {
        if (!userId) return reply(event, ack, { ok: false, code: 'UNAUTHENTICATED' }), false;
        if (!isPlainObject(payload) || !isId(payload.streamId)) return reply(event, ack, { ok: false, code: 'INVALID_PAYLOAD' }), false;
        if (!takeToken(bucket, PARTY_RATE[0], PARTY_RATE[1])) return reply(event, ack, { ok: false, code: 'RATE_LIMITED' }), false;
        return true;
    };

    for (const [event, [valid, build]] of Object.entries(PARTY_EVENTS)) {
        socket.on(event, async (payload, ack) => {
            if (!guard(event, payload, ack)) return;
            if (!valid(payload)) return reply(event, ack, { ok: false, code: 'INVALID_PAYLOAD' });
            const sid = String(payload.streamId);
            if (socket.data.partyStreamId !== sid) return reply(event, ack, { ok: false, code: 'NOT_IN_ROOM' });
            try {
                reply(event, ack, await service.runUserAction(sid, userId, build(payload)));
            } catch (err) {
                log.error?.(`[Party] ${event} failed for ${userId} in ${sid}: ${err.message}`);
                reply(event, ack, { ok: false, code: 'SERVER_ERROR' });
            }
        });
    }

    socket.on('party_state', async (payload, ack) => {
        if (!guard('party_state', payload, ack)) return;
        const sid = String(payload.streamId);
        try {
            const view = await service.roomView(sid, userId);
            if (typeof ack === 'function') ack({ success: Boolean(view), code: view ? null : 'NOT_PARTY', room: view });
            else if (view) socket.emit('party_seats', view);
        } catch (err) {
            log.error?.(`[Party] party_state failed for ${userId} in ${sid}: ${err.message}`);
            reply('party_state', ack, { ok: false, code: 'SERVER_ERROR' });
        }
    });

    const leaveCurrent = async (intentional, opts) => {
        const sid = socket.data.partyStreamId;
        if (!sid) return;
        delete socket.data.partyStreamId;
        await service.onSocketLeave(sid, userId, intentional, opts);
    };

    return {
        /** Counts each socket once per room; switching rooms without leave_stream leaves the old one. */
        async onJoin(streamId) {
            if (!userId || !streamId) return;
            const sid = String(streamId);
            try {
                if (socket.data.partyStreamId === sid) return;
                if (socket.data.partyStreamId) await leaveCurrent(true);
                if (!(await service.isParty(sid))) return;
                socket.data.partyStreamId = sid;
                await service.onSocketJoin(sid, userId);
            } catch (err) {
                log.error?.(`[Party] join tracking failed for ${userId} in ${sid}: ${err.message}`);
            }
        },
        async onLeave(streamId) {
            if (!userId || String(streamId) !== socket.data.partyStreamId) return;
            try {
                await leaveCurrent(true);
            } catch (err) {
                log.error?.(`[Party] leave tracking failed for ${userId}: ${err.message}`);
            }
        },
        async onDisconnect(shuttingDown) {
            if (!userId) return;
            try {
                await leaveCurrent(false, { countOnly: Boolean(shuttingDown) });
            } catch (err) {
                log.error?.(`[Party] disconnect tracking failed for ${userId}: ${err.message}`);
            }
        },
    };
};
