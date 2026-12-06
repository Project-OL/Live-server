import crypto from 'crypto';
import { client as redisClient } from '../config/redis.js';
import { TIMED_SEATS, seatOf } from './partyRules.js';

/**
 * Party timed-seat time (owner rules R7/R8). A user's time counts while ALL hold:
 *   seat 2–4, face-verified female, not self-muted, not host-muted, not away, and LiveKit shows a
 *   published, unmuted microphone track.
 *
 * Counted time is a series of intervals ("accruals"):
 *   party:accrual:<sid>     HASH  userId → JSON { id, seat, startedAt, verifiedAt }   (open intervals)
 *   party:user_accrual:<uid> STRING same JSON + sid, EX 1 h (ol-node-rest reads it for the live status)
 *   party:fem_ok:<uid>       STRING '1' | '0', EX 10 min (face-verified female cache)
 *   party:accrual_retry      LIST  closed segments whose DB write failed (retried by the tick)
 *
 * - The leader tick (partyReconciler, every PARTY_RECONCILE_MS) is the only place that OPENS an
 *   interval or moves `verifiedAt` forward, and only from LiveKit's own view of the mic.
 * - Never over-credit: an interval closes at `verifiedAt` when the tick finds the user no longer
 *   counting; a seat event (unseat, move off a timed seat, mute, away) closes it at
 *   min(now, verifiedAt + VERIFY_SLACK_MS). Opens lose at most one tick.
 * - Intervals are checkpointed every CHECKPOINT_MS and split at 00:00 UTC (rewards use UTC days).
 * - Open/update/close are compare-and-set on the exact stored JSON (Lua), so a tick and a seat
 *   event racing on two nodes never write one interval twice. The DB write is idempotent too
 *   (segment id = accrual id; the daily total grows only when the segment row was inserted).
 */
export const VERIFY_SLACK_MS = 20_000;
export const CHECKPOINT_MS = 10 * 60_000;
export const FEM_CACHE_SEC = 600;
const POINTER_TTL_SEC = 3600;
const DAY_MS = 86_400_000;

export const accrualKey = (sid) => `party:accrual:${sid}`;
export const userAccrualKey = (uid) => `party:user_accrual:${uid}`;
export const femKey = (uid) => `party:fem_ok:${uid}`;
export const RETRY_KEY = 'party:accrual_retry';

const utcDayStart = (ms) => ms - (ms % DAY_MS);

/** KEYS: hash, pointer. ARGV: field, expected ('' = absent), next ('' = delete), pointerJson, ttl. */
export const ACCRUAL_CAS_LUA = `
local cur = redis.call('HGET', KEYS[1], ARGV[1])
if ARGV[2] == '' then
  if cur then return 0 end
elseif cur ~= ARGV[2] then
  return 0
end
if ARGV[3] == '' then
  redis.call('HDEL', KEYS[1], ARGV[1])
  local p = redis.call('GET', KEYS[2])
  if p and string.find(p, ARGV[6], 1, true) then redis.call('DEL', KEYS[2]) end
else
  redis.call('HSET', KEYS[1], ARGV[1], ARGV[3])
  redis.call('EXPIRE', KEYS[1], 86400)
  redis.call('SET', KEYS[2], ARGV[4], 'EX', tonumber(ARGV[5]))
end
return 1`;

/** Seat-side part of the rule (no DB, no LiveKit). */
export const seatCounts = (state, userId) => {
    const n = seatOf(state, userId);
    if (!TIMED_SEATS.includes(n)) return false;
    const s = state.seats[n - 1];
    return !s.selfMuted && !s.hostMuted && !s.away;
};

const defaultDeps = () => ({
    redis: redisClient,
    now: () => Date.now(),
    uuid: () => crypto.randomUUID(),
    log: console,
    /** Face-verified female (same rule as ol-node-rest's gender lock). */
    isVerifiedFemale: async (userId) => {
        const { default: prisma } = await import('../config/prisma.js');
        const [user, kyc, face] = await Promise.all([
            prisma.user.findUnique({ where: { id: userId }, select: { gender: true } }),
            prisma.agencyApplicationKyc.findUnique({ where: { userId }, select: { faceVerified: true } }),
            prisma.userFaceProfile.findUnique({ where: { userId }, select: { status: true } }),
        ]);
        const female = String(user?.gender || '').trim().toLowerCase() === 'female';
        return female && (Boolean(kyc?.faceVerified) || face?.status === 'INDEXED');
    },
    /**
     * Insert the segment and add its seconds to the daily total, once per segment id.
     * Returns true when written (or already written).
     */
    writeSegment: async (seg) => {
        const { default: prisma } = await import('../config/prisma.js');
        await prisma.$transaction(async (tx) => {
            const ins = await tx.partySeatSegment.createMany({
                data: [{
                    id: seg.id,
                    streamId: seg.sid,
                    userId: seg.userId,
                    seatIndex: seg.seat,
                    startedAt: new Date(seg.startedAt),
                    endedAt: new Date(seg.endedAt),
                    seconds: seg.seconds,
                    rewardDay: new Date(utcDayStart(seg.startedAt)),
                    endReason: seg.reason,
                }],
                skipDuplicates: true,
            });
            if (ins.count === 1) {
                await tx.$executeRaw`
                    INSERT INTO party_seat_daily (user_id, reward_day, seconds, updated_at)
                    VALUES (${seg.userId}::uuid, ${new Date(utcDayStart(seg.startedAt))}::date, ${seg.seconds}, now())
                    ON CONFLICT (user_id, reward_day)
                    DO UPDATE SET seconds = party_seat_daily.seconds + EXCLUDED.seconds, updated_at = now()`;
            }
        });
        return true;
    },
    /** Written party seconds for the user's UTC day (party_seat_daily). */
    dailySeconds: async (userId, dayStartMs) => {
        const { default: prisma } = await import('../config/prisma.js');
        const row = await prisma.partySeatDaily.findUnique({
            where: { userId_rewardDay: { userId, rewardDay: new Date(dayStartMs) } },
            select: { seconds: true },
        });
        return row?.seconds ?? 0;
    },
    /** `party_seat_time` to the user's own channel (the timed-seat counter in the app). */
    notify: async (userId, payload) => {
        const { broadcastToStream } = await import('../routes/service/socket-live-service.js');
        broadcastToStream(`user:${userId}`, 'party_seat_time', payload);
    },
});

export const createPartyAccrual = (overrides = {}) => {
    const d = { ...defaultDeps(), ...overrides };

    const cas = async (sid, userId, expected, next, pointerObj) => {
        const r = await d.redis.eval(ACCRUAL_CAS_LUA, {
            keys: [accrualKey(sid), userAccrualKey(userId)],
            arguments: [
                userId,
                expected || '',
                next || '',
                pointerObj ? JSON.stringify(pointerObj) : '',
                String(POINTER_TTL_SEC),
                // pointer match on delete: only drop the pointer that names this accrual
                expected ? `"id":"${JSON.parse(expected).id}"` : '\u0000',
            ],
        });
        return Number(r) === 1;
    };

    const femCache = async (userId) => {
        const c = await d.redis.get(femKey(userId));
        if (c === '1' || c === '0') return c === '1';
        let ok = false;
        try {
            ok = await d.isVerifiedFemale(userId);
        } catch (err) {
            d.log.warn?.(`[PartyAccrual] female check failed for ${userId}: ${err.message}`);
            return false; // never credit on doubt
        }
        await d.redis.set(femKey(userId), ok ? '1' : '0', { EX: FEM_CACHE_SEC });
        return ok;
    };

    const persist = async (seg) => {
        if (seg.seconds <= 0) return;
        try {
            await d.writeSegment(seg);
        } catch (err) {
            d.log.error?.(`[PartyAccrual] segment write failed (${seg.id}), queued for retry: ${err.message}`);
            await d.redis.rPush(RETRY_KEY, JSON.stringify(seg)).catch(() => { });
        }
    };

    /** Close one open interval at `endAt` (CAS on the stored JSON). Returns the segment or null. */
    const close = async (sid, userId, raw, endAt, reason) => {
        const open = JSON.parse(raw);
        const end = Math.max(open.startedAt, Math.min(endAt, open.verifiedAt + VERIFY_SLACK_MS));
        if (!(await cas(sid, userId, raw, ''))) return null; // someone else closed / changed it
        const seg = {
            id: open.id, sid, userId, seat: open.seat, startedAt: open.startedAt, endedAt: end,
            seconds: Math.floor((end - open.startedAt) / 1000), reason,
        };
        await persist(seg);
        return seg;
    };

    /**
     * Tell each user their party seconds today: the written daily total plus the open interval up to
     * now (`counting: true` while one is open). Best effort: a failed read or emit never affects accrual.
     */
    const notifySeatTime = async (sid, users, now) => {
        if (!users.size) return;
        const open = (await d.redis.hGetAll(accrualKey(sid)).catch(() => null)) || {};
        const dayStart = utcDayStart(now);
        await Promise.allSettled([...users].map(async (userId) => {
            let o = null;
            try { o = open[userId] ? JSON.parse(open[userId]) : null; } catch { o = null; }
            const provisional = o ? Math.max(0, Math.floor((now - Math.max(o.startedAt, dayStart)) / 1000)) : 0;
            const written = await d.dailySeconds(userId, dayStart);
            await d.notify(userId, { streamId: sid, counting: Boolean(o), secondsToday: written + provisional });
        }));
    };

    const openNew = async (sid, userId, seat, at) => {
        const next = { id: d.uuid(), seat, startedAt: at, verifiedAt: at };
        const ok = await cas(sid, userId, '', JSON.stringify(next), { sid, ...next });
        return ok ? next : null;
    };

    return {
        seatCounts,

        /**
         * Leader tick for one party: `participants` = listPartyParticipants() Map (null = LiveKit
         * unavailable: nothing opens or advances, open intervals keep their last verifiedAt).
         */
        async tick(sid, state, participants) {
            const out = { opened: 0, closed: 0, verified: 0 };
            const now = d.now();
            const open = (await d.redis.hGetAll(accrualKey(sid))) || {};

            // Who counts right now (only knowable with LiveKit).
            const counting = new Map(); // userId -> seat
            if (participants && state) {
                for (const n of TIMED_SEATS) {
                    const s = state.seats[n - 1];
                    if (!s || !seatCounts(state, s.userId)) continue;
                    const p = participants.get(s.userId);
                    if (!p || !p.micPublished || p.micMuted !== false) continue;
                    if (!(await femCache(s.userId))) continue;
                    counting.set(s.userId, n);
                }
            }
            const countingNow = [...counting.keys()];

            // Close what no longer counts (at the last verified moment), advance what does.
            for (const [userId, raw] of Object.entries(open)) {
                let o;
                try { o = JSON.parse(raw); } catch { await cas(sid, userId, raw, ''); continue; }
                if (!participants) continue; // can't verify: leave it, it can't grow anyway
                if (!counting.has(userId)) {
                    if (await close(sid, userId, raw, o.verifiedAt, 'NOT_COUNTING')) out.closed++;
                    continue;
                }
                const dayEnd = utcDayStart(o.startedAt) + DAY_MS;
                if (now >= dayEnd || now - o.startedAt >= CHECKPOINT_MS) {
                    // Split at midnight / checkpoint: close at the boundary, reopen from it.
                    const boundary = now >= dayEnd ? dayEnd : now;
                    const closedRaw = JSON.stringify({ ...o, verifiedAt: Math.max(o.verifiedAt, boundary) });
                    if (!(await cas(sid, userId, raw, closedRaw, { sid, ...o, verifiedAt: Math.max(o.verifiedAt, boundary) }))) continue;
                    if (await close(sid, userId, closedRaw, boundary, now >= dayEnd ? 'DAY_SPLIT' : 'CHECKPOINT')) out.closed++;
                    const re = { id: d.uuid(), seat: counting.get(userId), startedAt: boundary, verifiedAt: now };
                    if (await cas(sid, userId, '', JSON.stringify(re), { sid, ...re })) out.opened++;
                    counting.delete(userId);
                    continue;
                }
                const next = JSON.stringify({ ...o, verifiedAt: now });
                if (await cas(sid, userId, raw, next, { sid, ...o, verifiedAt: now })) out.verified++;
                counting.delete(userId);
            }

            // Open intervals for newly counting users.
            for (const [userId, seat] of counting) {
                if (await openNew(sid, userId, seat, now)) out.opened++;
            }
            if (participants) await notifySeatTime(sid, new Set([...Object.keys(open), ...countingNow]), now).catch(() => { });
            return out;
        },

        /** Seat events (any node): close intervals the new seat state no longer allows. */
        async onSeatEffects(sid, state, effects) {
            const users = new Set();
            for (const e of effects) {
                if (['UNSEATED', 'MOVED', 'MUTE_CHANGED', 'AWAY'].includes(e.type)) users.add(e.userId);
            }
            if (!users.size) return 0;
            let closed = 0;
            const now = d.now();
            const stopped = new Set();
            for (const userId of users) {
                if (state && seatCounts(state, userId)) continue; // e.g. moved 2 → 3: still counting
                const raw = await d.redis.hGet(accrualKey(sid), userId);
                if (!raw) continue;
                const reason = effects.find((e) => e.userId === userId)?.type || 'SEAT_EVENT';
                if (await close(sid, userId, raw, now, reason)) {
                    closed++;
                    stopped.add(userId);
                }
            }
            await notifySeatTime(sid, stopped, now).catch(() => { });
            return closed;
        },

        /** Room ended: close everything at min(now, verifiedAt + slack). */
        async closeAll(sid, reason = 'ROOM_ENDED') {
            const open = (await d.redis.hGetAll(accrualKey(sid))) || {};
            const now = d.now();
            let closed = 0;
            for (const [userId, raw] of Object.entries(open)) {
                try {
                    if (await close(sid, userId, raw, now, reason)) closed++;
                } catch { await cas(sid, userId, raw, '').catch(() => { }); }
            }
            await d.redis.del(accrualKey(sid)).catch(() => { });
            return closed;
        },

        /** Retry segment writes that failed (leader tick). */
        async retryFailed(max = 50) {
            let done = 0;
            for (let i = 0; i < max; i++) {
                const raw = await d.redis.lPop(RETRY_KEY);
                if (!raw) break;
                const seg = JSON.parse(raw);
                try {
                    await d.writeSegment(seg);
                    done++;
                } catch {
                    await d.redis.rPush(RETRY_KEY, raw);
                    break;
                }
            }
            return done;
        },
    };
};

export const partyAccrual = createPartyAccrual();
