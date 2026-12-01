import { Prisma } from '@prisma/client';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Coins the sender actually spent on one `gift_transactions` row (alias `a`).
 *
 * The ledger's normal live-stream gift row stores the UNIT price in `coin_cost`, with the combo
 * count in `quantity` (ol-node-rest internalLedger giftSend, "Live-server parity"). Every other
 * context (LUCKY_SINGLE / LUCKY_COMBO, video_call, direct, livestream) stores the total.
 * Verified on prod 2026-11-26: live_stream multi-quantity rows debit coin_cost x quantity,
 * LUCKY_COMBO rows debit coin_cost.
 */
export const giftSpendSql = (a = 'gt') => {
    const t = Prisma.raw(a);
    return Prisma.sql`(CASE WHEN ${t}.context = 'live_stream'
        THEN ${t}.coin_cost::bigint * GREATEST(${t}.quantity, 1)
        ELSE ${t}.coin_cost::bigint END)`;
};

/** Per-sender spend + host points for gifts to `hostId` since `since`. */
const fanTotalsCte = (hostId, since) => Prisma.sql`
    fans AS (
        SELECT gt.sender_user_id AS user_id,
               SUM(${giftSpendSql('gt')})::bigint AS spent,
               SUM(gt.points_awarded)::bigint AS points
        FROM gift_transactions gt
        WHERE gt.receiver_user_id = ${hostId}::uuid
          AND gt.created_at >= ${since}
        GROUP BY gt.sender_user_id
    ),
    visible AS (
        SELECT f.* FROM fans f
        JOIN users u ON u.id = f.user_id
        WHERE NOT (u.privacy_mystery_rank AND u.vip_subscription_active)
    )`;

const toRow = (r) => ({ userId: r.user_id, spent: Number(r.spent ?? 0), points: Number(r.points ?? 0) });

/**
 * Top fans of a host, ordered by the points the host received from them (2026-12-01): each gift
 * row's stored `points_awarded`, i.e. the host's share of that spend at send time (60% for normal,
 * direct and video-call gifts, 4% for lucky gifts, per host_revenue_share_config). Ties break on
 * coins spent, then user id so the order is stable.
 * Mystery-rank VIPs are dropped before the limit, so the list holds `limit` visible fans.
 */
export async function queryTopFans(db, { hostId, since, limit = 50 }) {
    const rows = await db.$queryRaw`
        WITH ${fanTotalsCte(hostId, since)}
        SELECT user_id::text AS user_id, spent, points
        FROM visible
        ORDER BY points DESC, spent DESC, user_id ASC
        LIMIT ${limit}`;
    return rows.map(toRow);
}

/**
 * The viewer's own standing with the same ordering as `queryTopFans`: rank = 1 + visible fans
 * ordered before them. The viewer is always counted for themselves, even when they are a
 * Mystery-rank VIP hidden from the list. Returns null when they sent nothing in the window.
 */
export async function queryFanStanding(db, { hostId, since, userId }) {
    const [row] = await db.$queryRaw`
        WITH ${fanTotalsCte(hostId, since)},
        me AS (SELECT spent, points FROM fans WHERE user_id = ${userId}::uuid)
        SELECT me.spent, me.points,
               (SELECT count(*) FROM visible v
                WHERE v.user_id <> ${userId}::uuid
                  AND (v.points > me.points
                       OR (v.points = me.points AND v.spent > me.spent)
                       OR (v.points = me.points AND v.spent = me.spent AND v.user_id < ${userId}::uuid))
               )::bigint AS ahead
        FROM me`;
    if (!row) return null;
    return { rank: Number(row.ahead) + 1, spent: Number(row.spent ?? 0), points: Number(row.points ?? 0) };
}

/**
 * What each of `viewerIds` gave `hostId` since `since`:
 * Map(userId -> { spent: coins spent, points: host points received }).
 */
export async function queryViewerSpend(db, { hostId, viewerIds, since }) {
    // A non-uuid id (guest / bad input) would fail the whole ::uuid[] cast; it can't have gifts anyway.
    const ids = (viewerIds || []).filter((id) => typeof id === 'string' && UUID_RE.test(id));
    if (!ids.length || !UUID_RE.test(String(hostId))) return new Map();
    viewerIds = ids;
    const rows = await db.$queryRaw`
        SELECT gt.sender_user_id::text AS user_id,
               SUM(${giftSpendSql('gt')})::bigint AS spent,
               SUM(gt.points_awarded)::bigint AS points
        FROM gift_transactions gt
        WHERE gt.receiver_user_id = ${hostId}::uuid
          AND gt.sender_user_id = ANY(${viewerIds}::uuid[])
          AND gt.created_at >= ${since}
        GROUP BY gt.sender_user_id`;
    return new Map(rows.map((r) => [r.user_id, { spent: Number(r.spent ?? 0), points: Number(r.points ?? 0) }]));
}
