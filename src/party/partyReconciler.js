import { client as redisClient } from '../config/redis.js';
import prisma from '../config/prisma.js';
import { partyService as defaultService, PARTY_LIVE_SET, PARTY_ROOM_TYPE } from './partyService.js';
import { partyStateKey } from './partyStore.js';
import { partyAccrual as defaultAccrual } from './partyAccrual.js';

/**
 * Leader-only repair loop for party rooms (every PARTY_RECONCILE_MS, default 15 s):
 *   1. every live party (DB) → partyService.reconcile: LiveKit permissions match the seats,
 *      vanished speakers go away (grace), returning ones come back.
 *   2. a live party whose seat state is gone (Redis flush/failover) is re-created with the host.
 *   3. seat state whose stream is no longer live (admin stop, a crash between the DB end and the
 *      cleanup) is removed. Rooms younger than ORPHAN_MIN_AGE_MS are left alone: go-live writes
 *      the seat state a moment before the DB row.
 */
export const PARTY_RECONCILE_MS = Number(process.env.PARTY_RECONCILE_MS || 15_000);
export const ORPHAN_MIN_AGE_MS = 60_000;
export const PARTY_LISTENER_WARN = Number(process.env.PARTY_LISTENER_WARN || 1000);
const METRICS_EVERY_PASSES = Math.max(1, Math.round(60_000 / PARTY_RECONCILE_MS));
const CONCURRENCY = 4;

const inBatches = async (items, n, fn) => {
    for (let i = 0; i < items.length; i += n) {
        await Promise.allSettled(items.slice(i, i + n).map(fn));
    }
};

export const reconcileParties = async ({
    service = defaultService,
    redis = redisClient,
    liveParties = async () =>
        prisma.liveStream.findMany({ where: { isLive: true, roomType: PARTY_ROOM_TYPE }, select: { streamId: true, userId: true } }),
    now = () => Date.now(),
    log = console,
    accrual = defaultAccrual,
} = {}) => {
    const rows = await liveParties();
    const live = new Map(rows.filter((r) => r.streamId).map((r) => [r.streamId, r.userId]));
    const out = { reconciled: 0, recreated: 0, orphans: 0, fixed: 0, opened: 0, closed: 0, retried: 0, listeners: 0, maxListeners: 0 };

    await inBatches([...live], CONCURRENCY, async ([sid, hostId]) => {
        // Listener metric + SFU alert (one warning per room per 10 min; `[PartyMetrics]` in pm2 errors).
        const listeners = Number(await redis.sCard(`stream:active:${sid}`).catch(() => 0)) || 0;
        out.listeners += listeners;
        out.maxListeners = Math.max(out.maxListeners, listeners);
        if (listeners >= PARTY_LISTENER_WARN) {
            const first = await redis.set(`party:listener_warn:${sid}`, '1', { NX: true, EX: 600 }).catch(() => null);
            if (first) log.warn?.(`[PartyMetrics] room ${sid} has ${listeners} listeners (warn at ${PARTY_LISTENER_WARN}; cap PARTY_MAX_LISTENERS=${process.env.PARTY_MAX_LISTENERS || 'unset'})`);
        }
        if (!(await service.isParty(sid))) {
            log.warn?.(`[Party] live party ${sid} had no seat state; re-created with the host only`);
            if (await service.startParty(sid, hostId)) out.recreated++;
            return;
        }
        const r = await service.reconcile(sid);
        out.reconciled++;
        out.fixed += r?.fixed || 0;
        out.opened += r?.accrual?.opened || 0;
        out.closed += r?.accrual?.closed || 0;
    });

    const indexed = await redis.sMembers(PARTY_LIVE_SET);
    await inBatches(indexed.filter((sid) => !live.has(sid)), CONCURRENCY, async (sid) => {
        const raw = await redis.get(partyStateKey(sid));
        let since = 0;
        try {
            since = raw ? JSON.parse(raw).seats?.[0]?.since || 0 : 0;
        } catch { /* corrupt: remove */ }
        if (raw && now() - since < ORPHAN_MIN_AGE_MS) return;
        await service.endParty(sid);
        out.orphans++;
    });
    // Seat-time segments whose DB write failed earlier.
    out.retried = await accrual.retryFailed().catch(() => 0);
    return out;
};

let timer = null;

export const startPartyReconciler = () => {
    if (timer) return;
    let running = false;
    let pass = 0;
    timer = setInterval(async () => {
        if (running || !redisClient.isOpen) return;
        running = true;
        try {
            const { runAsLeader } = await import('../services/cluster.service.js');
            const r = await runAsLeader('party-reconcile', () => reconcileParties());
            if (r && (r.fixed || r.recreated || r.orphans || r.opened || r.closed || r.retried)) {
                console.log(`[Party] reconcile: ${JSON.stringify(r)}`);
            }
            if (r && r.reconciled && ++pass % METRICS_EVERY_PASSES === 0) {
                console.log(`[PartyMetrics] rooms=${r.reconciled} listeners=${r.listeners} maxRoom=${r.maxListeners}`);
            }
        } catch (err) {
            console.error('[Party] reconcile failed:', err.message);
        } finally {
            running = false;
        }
    }, PARTY_RECONCILE_MS);
    timer.unref?.();
};

export const stopPartyReconciler = () => {
    if (timer) clearInterval(timer);
    timer = null;
};
