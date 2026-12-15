import { client as redisClient } from '../../config/redis.js';
import { cfgMode } from '../../utils/liveCfg.js';
import { hostBgKey } from './hostBackgroundEnd.js';
import { hostAwayKey } from './hostAway.js';
import { hostNoVideoKey } from './hostNoVideo.js';
import { switchingKey, hostNetKey, lkLeftKey } from './liveState.js';

/**
 * LIVE-71 (B-5): the live list shows lives that have a picture, best first, across the whole list
 * (the celebrity / royal sort used to run inside each page of 20 only).
 *
 * Hidden: the host left the app (LIVE-70 / host-away grace), or has sent no video for 90 s
 * (`stream:host_novideo_since`), or has been out of LiveKit for 90 s.
 * Order: healthy first (camera off, switching, weak or just reconnecting come after), then
 * celebrity, royal, others, then more viewers, then newest.
 *
 * Switch: Redis live:cfg:list_rank_mode, else LIVE_LIST_RANK_MODE: off | log | enforce (default
 * enforce). off / log = the old newest-first paging (log also prints what would be hidden).
 */
export const HIDE_AFTER_MS = 90_000;
const CACHE_MS = 3000;

export const listRankMode = (opts) => cfgMode('live:cfg:list_rank_mode', 'LIVE_LIST_RANK_MODE', 'enforce', opts);

/** 1 celebrity, 2 royal, 3 other (same rule the list controller used per page). */
export const hostTagPriority = (tags = []) => {
    if (!Array.isArray(tags) || tags.length === 0) return 3;
    const normalized = tags.map((t) => String(t).toLowerCase().trim());
    if (normalized.some((t) => t.includes('celebrity host') || t === 'celebrity')) return 1;
    if (normalized.some((t) => t.includes('royal host') || t === 'royal')) return 2;
    return 3;
};

/**
 * Health of one stream from its Redis facts. Pure.
 * @returns {{ hidden: boolean, rank: 0|1, why?: string }}
 */
export const healthFromFacts = (f, now = Date.now()) => {
    if (f.bg) return { hidden: true, rank: 1, why: 'away' };
    if (f.away) return { hidden: true, rank: 1, why: 'away_grace' };
    const noVideoSince = Number(f.noVideoSince);
    if (f.noVideoSince && Number.isFinite(noVideoSince) && now - noVideoSince >= HIDE_AFTER_MS) {
        return { hidden: true, rank: 1, why: 'no_video' };
    }
    let lkLeftAt = null;
    if (f.lkLeft) {
        try {
            lkLeftAt = Number(JSON.parse(f.lkLeft)?.at);
        } catch {
            lkLeftAt = null;
        }
    }
    if (Number.isFinite(lkLeftAt) && now - lkLeftAt >= HIDE_AFTER_MS) return { hidden: true, rank: 1, why: 'reconnecting' };
    if (f.cameraOff || f.switching || f.net === 'weak' || f.noVideoSince || Number.isFinite(lkLeftAt)) return { hidden: false, rank: 1 };
    return { hidden: false, rank: 0 };
};

/** Health and viewer count for each stream: Map streamIdKey -> { hidden, rank, viewers, why? }. */
export const readListHealth = async (streams, { redis = redisClient, now = Date.now() } = {}) => {
    const out = new Map();
    if (!streams.length) return out;
    const ids = streams.map((s) => String(s.streamId || s.id));
    if (!redis?.isOpen) {
        ids.forEach((id) => out.set(id, { hidden: false, rank: 0, viewers: 0 }));
        return out;
    }
    const keys = [];
    for (const id of ids) {
        keys.push(hostBgKey(id), hostAwayKey(id), hostNoVideoKey(id), `stream:camera_off_at:${id}`,
            switchingKey(id), hostNetKey(id), lkLeftKey(id));
    }
    const [vals, viewers] = await Promise.all([
        redis.mGet(keys),
        Promise.all(ids.map((id) => redis.sCard(`stream:active:${id}`).catch(() => 0))),
    ]);
    ids.forEach((id, i) => {
        const v = vals.slice(i * 7, i * 7 + 7);
        const h = healthFromFacts({
            bg: v[0], away: v[1], noVideoSince: v[2], cameraOff: v[3], switching: v[4], net: v[5], lkLeft: v[6],
        }, now);
        out.set(id, { ...h, viewers: Number(viewers[i]) || 0 });
    });
    return out;
};

/** Visible streams, best first. Pure. `tagsOf(userId)` = the host's admin tags. */
export const rankStreams = (streams, health, tagsOf) => {
    const time = (s) => new Date(s.startedAt || s.createdAt || 0).getTime() || 0;
    return streams
        .filter((s) => !health.get(String(s.streamId || s.id))?.hidden)
        .map((s) => {
            const h = health.get(String(s.streamId || s.id)) || { rank: 0, viewers: 0 };
            return { s, rank: h.rank, tag: hostTagPriority(tagsOf(s.userId)), viewers: h.viewers, t: time(s) };
        })
        .sort((a, b) => a.rank - b.rank || a.tag - b.tag || b.viewers - a.viewers || b.t - a.t)
        .map((x) => x.s);
};

const cache = new Map();

/**
 * Rank a full set of live rows (already filtered by country / following) and return one page.
 * `cacheKey` null = no cache (per-user lists). `loadTags(userIds)` -> Map userId -> tags.
 */
export const rankedPage = async ({ rows, cacheKey = null, skip, take, loadTags, now = Date.now(), redis = redisClient }) => {
    let ranked = null;
    const hit = cacheKey ? cache.get(cacheKey) : null;
    if (hit && now - hit.at < CACHE_MS) ranked = hit.ranked;
    if (!ranked) {
        const rowList = typeof rows === 'function' ? await rows() : rows;
        const health = await readListHealth(rowList, { redis, now });
        const tags = await loadTags([...new Set(rowList.map((s) => s.userId).filter(Boolean))]);
        ranked = rankStreams(rowList, health, (uid) => tags.get(uid) || []);
        if (cacheKey) {
            cache.set(cacheKey, { at: now, ranked });
            if (cache.size > 500) cache.clear();
        }
    }
    return { streams: ranked.slice(skip, skip + take), total: ranked.length };
};

/** Only the hidden filter (nearby list keeps its distance order). */
export const dropHidden = async (streams, opts = {}) => {
    const health = await readListHealth(streams, opts);
    return streams.filter((s) => !health.get(String(s.streamId || s.id))?.hidden);
};

export const _resetListCache = () => cache.clear();
