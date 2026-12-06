import { client as redisClient } from '../config/redis.js';
import { applySeatAction, createPartyState, seatOf } from './partyRules.js';

/**
 * Party room state in Redis: the whole room (seats, request queue, invites) is ONE JSON value, so a
 * seat change is one atomic compare-and-set no matter how many Live-server nodes run.
 *
 *   party:state:<sid>        STRING JSON (partyRules.js state), EX STATE_TTL_SEC, refreshed on write
 *   party:user_seat:<uid>    STRING <sid> while the user holds a seat in that room (one seat per user
 *                            across all parties). A pointer whose room no longer lists the user (room
 *                            ended by admin stop, crash) is stale and is simply overwritten.
 *
 * update(): GET → applySeatAction → CAS (Lua compares every key it writes with the value read) →
 * retry on a concurrent write. Rules stay in plain JS (unit-tested); Lua is a generic multi-key CAS.
 */
export const STATE_TTL_SEC = 24 * 3600;
/** Optimistic attempts before queueing behind the room lock. */
export const OPTIMISTIC_ATTEMPTS = 2;
/** Attempts while holding the lock (only lock-free first attempts of others can still race). */
export const LOCKED_ATTEMPTS = 6;
export const LOCK_TTL_MS = 2000;
export const LOCK_WAIT_MS = 3000;
export const partyLockKey = (sid) => `party:lock:${sid}`;

const RELEASE_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const partyStateKey = (sid) => `party:state:${sid}`;
export const userSeatKey = (uid) => `party:user_seat:${uid}`;

/**
 * KEYS = k1..kn; ARGV = [ttlSec, exp1, new1, exp2, new2, ...].
 * exp '' = key must not exist; new '' = delete. Returns 0 on success, else the 1-based index of the
 * first key whose value changed since it was read.
 */
export const CAS_LUA = `
local ttl = tonumber(ARGV[1])
for i = 1, #KEYS do
  local exp = ARGV[2 * i]
  local cur = redis.call('GET', KEYS[i])
  if exp == '' then
    if cur then return i end
  elseif cur ~= exp then
    return i
  end
end
for i = 1, #KEYS do
  local nv = ARGV[2 * i + 1]
  if nv == '' then
    redis.call('DEL', KEYS[i])
  else
    redis.call('SET', KEYS[i], nv, 'EX', ttl)
  end
end
return 0`;

const cas = async (redis, entries) => {
    const keys = entries.map((e) => e.key);
    const args = [String(STATE_TTL_SEC)];
    for (const e of entries) args.push(e.expected ?? '', e.next ?? '');
    const r = await redis.eval(CAS_LUA, { keys, arguments: args });
    return Number(r) === 0;
};

export const SEATED_ELSEWHERE = 'SEATED_ELSEWHERE';
export const ROOM_GONE = 'ROOM_GONE';
export const BUSY = 'BUSY';

export const createPartyStore = ({ redis = redisClient, log = console } = {}) => {
    const readState = async (sid) => {
        const raw = await redis.get(partyStateKey(sid));
        if (!raw) return { raw: null, state: null };
        try {
            return { raw, state: JSON.parse(raw) };
        } catch {
            log.error?.(`[Party] corrupt state for ${sid}`);
            return { raw: null, state: null };
        }
    };

    /** Is `uid`'s pointer to another room still real (that room lists them on a seat)? */
    const seatedInOtherRoom = async (sid, uid, pointer) => {
        if (!pointer || pointer === sid) return false;
        const other = await readState(pointer);
        return Boolean(other.state && seatOf(other.state, uid));
    };

    const CONFLICT = Symbol('conflict');

    /** One read → apply → CAS. Returns the result, or CONFLICT when another write got in first. */
    const tryOnce = async (sid, action, ctx) => {
        const { raw, state } = await readState(sid);
        if (!state) return { ok: false, code: ROOM_GONE, effects: [], changed: false };

        const res = applySeatAction(state, action, { ...ctx, now: ctx.now ?? Date.now() });
        if (!res.changed) return { ...res, state: res.state ?? state, effects: res.effects ?? [] };

        const entries = [{ key: partyStateKey(sid), expected: raw, next: JSON.stringify(res.state) }];
        // One seat per user: claim the pointer of everyone seated by this action, release it for
        // everyone unseated. MOVE keeps the pointer (same room).
        for (const e of res.effects) {
            if (e.type !== 'SEATED' && e.type !== 'UNSEATED') continue;
            const key = userSeatKey(e.userId);
            if (entries.some((x) => x.key === key)) continue;
            const pointer = await redis.get(key);
            if (e.type === 'SEATED') {
                if (await seatedInOtherRoom(sid, e.userId, pointer)) {
                    return { ok: false, code: SEATED_ELSEWHERE, effects: [], changed: false };
                }
                entries.push({ key, expected: pointer ?? '', next: sid });
            } else if (pointer === sid) {
                entries.push({ key, expected: sid, next: '' });
            }
        }
        return (await cas(redis, entries)) ? res : CONFLICT;
    };

    /** Per-room lock (SET NX PX + token). Returns the token, or null after LOCK_WAIT_MS. */
    const acquireLock = async (sid) => {
        const token = `${process.pid}:${Math.random().toString(36).slice(2)}`;
        const deadline = Date.now() + LOCK_WAIT_MS;
        while (Date.now() < deadline) {
            const got = await redis.set(partyLockKey(sid), token, { NX: true, PX: LOCK_TTL_MS });
            if (got === 'OK') return token;
            await sleep(3 + Math.floor(Math.random() * 8));
        }
        return null;
    };

    return {
        readState,

        /** Create the room (host on seat 1). Returns false if it already exists. */
        async init(sid, hostId, now = Date.now()) {
            const state = createPartyState({ hostId, now });
            // Go-live already ended any earlier room of this host, so their pointer is overwritten.
            const hostPointer = await redis.get(userSeatKey(hostId));
            return cas(redis, [
                { key: partyStateKey(sid), expected: '', next: JSON.stringify(state) },
                { key: userSeatKey(hostId), expected: hostPointer ?? '', next: sid },
            ]);
        },

        async snapshot(sid) {
            return (await readState(sid)).state;
        },

        /**
         * Apply one action atomically.
         * Fast path: read → apply → CAS, up to OPTIMISTIC_ATTEMPTS. Under contention (many users
         * tapping at once) the caller queues behind a short per-room lock instead of retrying blindly,
         * so nobody is refused for being busy. The CAS stays the guarantee; the lock only orders.
         * @returns {Promise<{ok: boolean, code?: string, state?: object, effects: object[], changed: boolean}>}
         */
        async update(sid, action, ctx) {
            for (let attempt = 1; attempt <= OPTIMISTIC_ATTEMPTS; attempt++) {
                const r = await tryOnce(sid, action, ctx);
                if (r !== CONFLICT) return r;
            }
            const token = await acquireLock(sid);
            if (!token) {
                log.warn?.(`[Party] lock wait timed out for ${sid} ${action.type}`);
                return { ok: false, code: BUSY, effects: [], changed: false };
            }
            try {
                for (let attempt = 1; attempt <= LOCKED_ATTEMPTS; attempt++) {
                    const r = await tryOnce(sid, action, ctx);
                    if (r !== CONFLICT) return r;
                    await sleep(1 + Math.floor(Math.random() * 3));
                }
            } finally {
                await redis.eval(RELEASE_LUA, { keys: [partyLockKey(sid)], arguments: [token] }).catch(() => { });
            }
            log.warn?.(`[Party] CAS gave up under lock for ${sid} ${action.type}`);
            return { ok: false, code: BUSY, effects: [], changed: false };
        },

        /** Room ended: drop the state and every seat pointer that still points here. */
        async destroy(sid) {
            const { state } = await readState(sid);
            const keys = [partyStateKey(sid), `party:conns:${sid}`, `party:lk_miss:${sid}`];
            if (state) {
                for (const seat of state.seats) {
                    if (!seat) continue;
                    const key = userSeatKey(seat.userId);
                    if ((await redis.get(key)) === sid) keys.push(key);
                }
            }
            await redis.del(keys);
            return state;
        },
    };
};

export const partyStore = createPartyStore();
