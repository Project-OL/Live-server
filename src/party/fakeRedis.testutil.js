import { CAS_LUA } from "./partyStore.js";
import { ACCRUAL_CAS_LUA } from "./partyAccrual.js";

/** In-memory Redis for party unit tests (strings, hashes, CAS_LUA, lock release). */
export const fakeRedis = () => {
    const m = new Map();
    const h = new Map();
    const tick = () => new Promise((r) => setImmediate(r));
    const hash = (k) => {
        if (!h.has(k)) h.set(k, new Map());
        return h.get(k);
    };
    return {
        isOpen: true,
        m,
        h,
        get: async (k) => { await tick(); return m.has(k) ? m.get(k) : null; },
        set: async (k, v, o) => {
            await tick();
            if (o?.NX && m.has(k)) return null;
            m.set(k, v);
            if (o?.PX) setTimeout(() => { if (m.get(k) === v) m.delete(k); }, o.PX).unref?.();
            return "OK";
        },
        del: async (keys) => { for (const k of [].concat(keys)) { m.delete(k); h.delete(k); } return 1; },
        exists: async (k) => (m.has(k) || h.has(k) ? 1 : 0),
        expire: async () => 1,
        hGet: async (k, f) => hash(k).get(f) ?? null,
        hGetAll: async (k) => Object.fromEntries(h.get(k) || []),
        rPush: async (k, v) => { const l = m.get(k) || []; l.push(v); m.set(k, l); return l.length; },
        lPop: async (k) => { const l = m.get(k); return l && l.length ? l.shift() : null; },
        hSet: async (k, f, v) => { hash(k).set(f, String(v)); return 1; },
        hDel: async (k, f) => { hash(k).delete(f); return 1; },
        sAdd: async (k, v) => { const s = (m.get(k) instanceof Set ? m.get(k) : new Set()); s.add(v); m.set(k, s); return 1; },
        sRem: async (k, v) => { if (m.get(k) instanceof Set) m.get(k).delete(v); return 1; },
        sMembers: async (k) => (m.get(k) instanceof Set ? [...m.get(k)] : []),
        sCard: async (k) => (m.get(k) instanceof Set ? m.get(k).size : 0),
        hIncrBy: async (k, f, n) => {
            const v = Number(hash(k).get(f) || 0) + n;
            hash(k).set(f, String(v));
            return v;
        },
        eval: async (script, { keys, arguments: args }) => {
            if (script === ACCRUAL_CAS_LUA) {
                const [field, exp, next, pointer, , match] = args;
                const cur = hash(keys[0]).get(field) ?? null;
                if (exp === "" ? cur !== null : cur !== exp) return 0;
                if (next === "") {
                    hash(keys[0]).delete(field);
                    const p = m.get(keys[1]);
                    if (typeof p === "string" && p.includes(match)) m.delete(keys[1]);
                } else {
                    hash(keys[0]).set(field, next);
                    m.set(keys[1], pointer);
                }
                return 1;
            }
            if (script !== CAS_LUA) {
                if (m.get(keys[0]) === args[0]) m.delete(keys[0]);
                return 1;
            }
            for (let i = 0; i < keys.length; i++) {
                const exp = args[1 + 2 * i];
                const cur = m.has(keys[i]) ? m.get(keys[i]) : null;
                if (exp === "" ? cur !== null : cur !== exp) return i + 1;
            }
            for (let i = 0; i < keys.length; i++) {
                const nv = args[2 + 2 * i];
                if (nv === "") m.delete(keys[i]);
                else m.set(keys[i], nv);
            }
            return 0;
        },
    };
};
