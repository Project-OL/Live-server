import { cfgJson } from '../../utils/liveCfg.js';

/**
 * LIVE-71 (B-3): the "window rule" the app uses to decide when a network is weak enough to say so.
 * Sent with the join response and from GET /live-stream/net-rules, so it can be tuned without an
 * app release. Redis live:cfg:net_rules (JSON, partial is fine) overrides the defaults below.
 *
 * Each phone samples its own WebRTC stats every `sampleMs`. A second is bad when one of its limits
 * is crossed; the warning starts after `enterBad` bad seconds out of the last `windowSec`, clears after
 * `exitGood` good seconds in a row, and stays at least `minShowMs`. No warning in the `quietMs` after
 * joining, a minimize / restore, or a reconnect. LiveKit's own rating never starts a warning.
 */
export const DEFAULT_NET_RULES = Object.freeze({
    version: 1,
    sampleMs: 1000,
    windowSec: 10,
    enterBad: 6,
    exitGood: 5,
    minShowMs: 5000,
    quietMs: 8000,
    host: Object.freeze({ lossPct: 5, rttMs: 600, minUploadKbps: 400 }),
    viewer: Object.freeze({ lossPct: 5, jitterMs: 100 }),
    freezeSpinnerMs: 2000,
    freezeRetryMs: 10000,
    reconnectNoticeMs: 3000,
    offlineNoticeMs: 2000,
    hostNetRefreshMs: 10000,
});

const NUM_LIMITS = {
    sampleMs: [250, 5000], windowSec: [3, 60], enterBad: [1, 60], exitGood: [1, 60],
    minShowMs: [0, 60000], quietMs: [0, 60000], freezeSpinnerMs: [500, 30000],
    freezeRetryMs: [2000, 120000], reconnectNoticeMs: [0, 30000], offlineNoticeMs: [0, 30000],
    hostNetRefreshMs: [2000, 25000],
};
const SIDE_LIMITS = {
    host: { lossPct: [0.5, 50], rttMs: [100, 5000], minUploadKbps: [50, 5000] },
    viewer: { lossPct: [0.5, 50], jitterMs: [10, 2000] },
};

const pick = (v, [lo, hi], fallback) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= lo && n <= hi ? n : fallback;
};

/** Defaults with any valid override values merged in. Pure. */
export const mergeNetRules = (override) => {
    const o = override && typeof override === 'object' ? override : {};
    const out = { ...DEFAULT_NET_RULES, host: { ...DEFAULT_NET_RULES.host }, viewer: { ...DEFAULT_NET_RULES.viewer } };
    for (const [k, lim] of Object.entries(NUM_LIMITS)) out[k] = pick(o[k], lim, out[k]);
    for (const side of ['host', 'viewer']) {
        for (const [k, lim] of Object.entries(SIDE_LIMITS[side])) out[side][k] = pick(o[side]?.[k], lim, out[side][k]);
    }
    if (out.enterBad > out.windowSec) out.enterBad = out.windowSec;
    if (Number.isInteger(Number(o.version)) && Number(o.version) > 0) out.version = Number(o.version);
    return out;
};

export const getNetRules = async (opts = {}) => mergeNetRules(await cfgJson('live:cfg:net_rules', opts));
