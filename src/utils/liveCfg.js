import { client as redisClient } from '../config/redis.js';

/**
 * Live settings that ops can change in Redis without a restart (`live:cfg:*` keys), with an env
 * default underneath. Each key is read from Redis at most every 10 s per process; a Redis error
 * keeps the last value read.
 *
 * Same pattern as the LIVE-70 switch (live:cfg:host_bg_end_mode).
 */
const READ_EVERY_MS = 10_000;
const cache = new Map();

/** Raw string value of a live:cfg key, or null. */
export const cfgGet = async (key, { redis = redisClient, now = Date.now() } = {}) => {
    const hit = cache.get(key);
    if (hit && now - hit.at < READ_EVERY_MS) return hit.v;
    let v = hit ? hit.v : null;
    try {
        if (redis?.isOpen) v = await redis.get(key);
    } catch {
        /* keep the last value */
    }
    cache.set(key, { v: v ?? null, at: now });
    return v ?? null;
};

/** Milliseconds from Redis, else env, else the default; clamped to [min, max]. */
export const cfgMs = async (key, envName, defMs, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}, opts = {}) => {
    const clamp = (n) => Math.min(Math.max(n, min), max);
    const fromRedis = Number(await cfgGet(key, opts));
    if (Number.isFinite(fromRedis) && fromRedis > 0) return clamp(fromRedis);
    const fromEnv = Number(process.env[envName]);
    if (Number.isFinite(fromEnv) && fromEnv > 0) return clamp(fromEnv);
    return clamp(defMs);
};

/** off | log | enforce from Redis, else env, else the default. */
const MODES = new Set(['off', 'log', 'enforce']);
export const cfgMode = async (key, envName, def, opts = {}) => {
    const r = String((await cfgGet(key, opts)) || '').trim().toLowerCase();
    if (MODES.has(r)) return r;
    const e = String(process.env[envName] || '').trim().toLowerCase();
    if (MODES.has(e)) return e;
    return def;
};

/** A JSON object from Redis (bad JSON = null). */
export const cfgJson = async (key, opts = {}) => {
    const raw = await cfgGet(key, opts);
    if (!raw) return null;
    try {
        const v = JSON.parse(raw);
        return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
    } catch {
        return null;
    }
};

export const _resetCfgCache = () => cache.clear();
