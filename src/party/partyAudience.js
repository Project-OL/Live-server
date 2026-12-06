import { client as redisClient } from '../config/redis.js';

/**
 * Batched audience updates for party rooms (unlimited listeners).
 *
 * Live rooms broadcast `user_joined` + an "X joined" chat line per viewer: O(N²) traffic once
 * thousands listen. Party rooms instead record each join here and, every PARTY_AUDIENCE_FLUSH_MS,
 * send ONE event per changed room:
 *
 *   party_audience { streamId, count, recent: [≤ RECENT_MAX join cards, newest first] }
 *
 * `count` = visible audience (`stream:active:<sid>`, stealth and host excluded, as live).
 * Every node runs the flush; SPOP hands each dirty room to exactly one node, and the emit
 * goes through the Redis adapter to every node's sockets.
 */
export const PARTY_AUDIENCE_FLUSH_MS = Number(process.env.PARTY_AUDIENCE_FLUSH_MS || 2000);
export const RECENT_MAX = 5;
export const AUD_DIRTY = 'party:aud_dirty';
export const audBufKey = (sid) => `party:aud_buf:${sid}`;
const BUF_TTL_SEC = 60;
const FLUSH_BATCH = 200;

export const createPartyAudience = ({
    redis = redisClient,
    emit = async (sid, data) => (await import('../routes/service/socket-live-service.js')).broadcastToStream(sid, 'party_audience', data),
    log = console,
} = {}) => {
    /** A visible (non-host, non-stealth) user joined: card = { userId, publicId, name, username, ride, wealthLevel }. */
    const noteJoin = async (sid, card) => {
        await redis
            .multi()
            .lPush(audBufKey(sid), JSON.stringify(card))
            .lTrim(audBufKey(sid), 0, RECENT_MAX - 1)
            .expire(audBufKey(sid), BUF_TTL_SEC)
            .sAdd(AUD_DIRTY, sid)
            .exec();
    };

    /** The count changed (leave / disconnect): next flush sends the new count. */
    const noteChange = async (sid) => {
        await redis.sAdd(AUD_DIRTY, sid);
    };

    /** One pass: emit for every dirty room. Returns the number of rooms sent. */
    const flush = async () => {
        let sent = 0;
        for (;;) {
            // node-redis v5+: SPOP with a count is sPopCount (sPop ignores a count).
            const list = (await redis.sPopCount(AUD_DIRTY, FLUSH_BATCH)) || [];
            if (!list.length) break;
            for (const sid of list) {
                try {
                    const [rawRecent] = await redis.multi().lRange(audBufKey(sid), 0, RECENT_MAX - 1).del(audBufKey(sid)).exec();
                    const recent = (rawRecent || []).map((r) => { try { return JSON.parse(r); } catch { return null; } }).filter(Boolean);
                    const count = Number(await redis.sCard(`stream:active:${sid}`)) || 0;
                    await emit(sid, { streamId: sid, count, recent });
                    sent++;
                } catch (err) {
                    log.warn?.(`[PartyAudience] flush failed for ${sid}: ${err.message}`);
                }
            }
            if (list.length < FLUSH_BATCH) break;
        }
        return sent;
    };

    let timer = null;
    return {
        noteJoin,
        noteChange,
        flush,
        start() {
            if (timer) return;
            let busy = false;
            timer = setInterval(async () => {
                if (busy || !redis.isOpen) return;
                busy = true;
                try { await flush(); } catch (err) { log.warn?.(`[PartyAudience] flush pass failed: ${err.message}`); } finally { busy = false; }
            }, PARTY_AUDIENCE_FLUSH_MS);
            timer.unref?.();
        },
        stop() {
            if (timer) clearInterval(timer);
            timer = null;
        },
    };
};

export const partyAudience = createPartyAudience();
