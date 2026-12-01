/**
 * Fans ranking + viewer contribution rank by HOST POINTS received (2026-12-01): the stored
 * `points_awarded` of each gift row (60% of spend for normal / direct / video-call gifts, 4% for
 * lucky gifts). `coins` in the response carries those points (the shipped app shows only `coins`);
 * `hostPoints` = same value, `coinsSpent` = coins the fan spent (combo quantity included).
 * Runs against the throwaway Postgres (tests/money/docker-compose.yml).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { prisma, live, makeUser, makeGift, closeAll } from "./helpers.mjs";
import { queryViewerSpend } from "../../src/routes/service/fansRanking.js";

after(closeAll);

const gt = (senderUserId, receiverUserId, giftId, { coinCost, quantity = 1, points, context = "live_stream", at } = {}) =>
    prisma.giftTransaction.create({
        data: {
            senderUserId, receiverUserId, giftId, coinCost, quantity, context,
            pointsAwarded: points ?? Math.floor(coinCost * quantity * 0.6),
            ...(at ? { createdAt: at } : {}),
        },
    });

test("ranks by host points: 15k normal (9k pts) beats 26k mostly lucky (3.8k pts)", async () => {
    const host = await makeUser();
    const normalFan = await makeUser();
    const luckyFan = await makeUser();
    const g = await makeGift(100);
    const lg = await makeGift(100, { isLucky: true });

    await gt(normalFan.id, host.id, g.id, { coinCost: 15000, quantity: 1, points: 9000 });
    await gt(luckyFan.id, host.id, lg.id, { coinCost: 21000, context: "LUCKY_SINGLE", points: 840 });
    await gt(luckyFan.id, host.id, g.id, { coinCost: 5000, quantity: 1, points: 3000 });

    const res = await live.getFansRankingService({ hostId: host.id, period: "weekly", currentUserId: luckyFan.id });
    assert.deepEqual(res.rankings.map(r => [r.userId, r.rank, r.coins, r.hostPoints, r.coinsSpent]), [
        [normalFan.id, 1, 9000, 9000, 15000],
        [luckyFan.id, 2, 3840, 3840, 26000],
    ]);
    assert.deepEqual(res.myRank, { rank: 2, coins: 3840, hostPoints: 3840, coinsSpent: 26000 });
});

test("coinsSpent counts combo quantity on live rows, stored totals elsewhere", async () => {
    const host = await makeUser();
    const combo = await makeUser();
    const lucky = await makeUser();
    const vc = await makeUser();
    const chat = await makeUser();
    const g10 = await makeGift(10);
    const gift = await makeGift(100, { isLucky: true });

    await gt(combo.id, host.id, g10.id, { coinCost: 10, quantity: 50, points: 300 });
    await gt(lucky.id, host.id, gift.id, { coinCost: 1000, quantity: 10, points: 40, context: "LUCKY_COMBO" });
    await gt(vc.id, host.id, gift.id, { coinCost: 300, quantity: 3, points: 180, context: "video_call" });
    await gt(chat.id, host.id, gift.id, { coinCost: 200, quantity: 1, points: 120, context: "direct" });

    const res = await live.getFansRankingService({ hostId: host.id, period: "monthly" });
    assert.deepEqual(res.rankings.map(r => [r.userId, r.coins, r.coinsSpent]), [
        [combo.id, 300, 500],
        [vc.id, 180, 300],
        [chat.id, 120, 200],
        [lucky.id, 40, 1000],
    ]);
    assert.equal(res.myRank.rank, null, "no viewer -> no rank");
});

test("ties break on coins spent; Mystery VIPs are hidden and not counted in My Rank", async () => {
    const host = await makeUser();
    const a = await makeUser();
    const b = await makeUser();
    const mystery = await makeUser();
    const me = await makeUser();
    const gift = await makeGift(10);
    await prisma.user.update({ where: { id: mystery.id }, data: { privacyMysteryRank: true, vipSubscriptionActive: true } });

    await gt(a.id, host.id, gift.id, { coinCost: 10, quantity: 20, points: 100 });            // 100 pts, 200 spent
    await gt(b.id, host.id, gift.id, { coinCost: 2500, context: "LUCKY_SINGLE", points: 100 }); // 100 pts, 2500 spent
    await gt(mystery.id, host.id, gift.id, { coinCost: 10, quantity: 90 });                   // 540 pts, hidden
    await gt(me.id, host.id, gift.id, { coinCost: 10, quantity: 5 });                         // 30 pts

    const res = await live.getFansRankingService({ hostId: host.id, period: "weekly", currentUserId: me.id });
    assert.deepEqual(res.rankings.map(r => r.userId), [b.id, a.id, me.id], "mystery left out, tie -> more coins spent first");
    assert.deepEqual(res.rankings.map(r => r.rank), [1, 2, 3]);
    assert.equal(res.myRank.rank, 3);

    // The Mystery VIP still sees their own place, ahead of everyone.
    const own = await live.getFansRankingService({ hostId: host.id, period: "weekly", currentUserId: mystery.id });
    assert.deepEqual(own.myRank, { rank: 1, coins: 540, hostPoints: 540, coinsSpent: 900 });
});

test("My Rank outside the top 50 uses the same points rule", async () => {
    const host = await makeUser();
    const gift = await makeGift(10);
    for (let i = 0; i < 50; i++) {
        const fan = await makeUser();
        await gt(fan.id, host.id, gift.id, { coinCost: 10, quantity: 10 + i }); // 60..354 pts
    }
    const me = await makeUser();
    // Spent the most coins of anyone, but on lucky gifts: 4% -> 40 pts, last.
    await gt(me.id, host.id, gift.id, { coinCost: 1000, context: "LUCKY_SINGLE", points: 40 });
    const res = await live.getFansRankingService({ hostId: host.id, period: "weekly", currentUserId: me.id });
    assert.equal(res.rankings.length, 50);
    assert.equal(res.rankings[0].coins, 354);
    assert.deepEqual(res.myRank, { rank: 51, coins: 40, hostPoints: 40, coinsSpent: 1000 });
});

test("period window: rows before the start are left out", async () => {
    const host = await makeUser();
    const fan = await makeUser();
    const gift = await makeGift(10);
    await gt(fan.id, host.id, gift.id, { coinCost: 10, quantity: 10, at: new Date(Date.now() - 8 * 86_400_000) });
    await gt(fan.id, host.id, gift.id, { coinCost: 10, quantity: 3 });
    const res = await live.getFansRankingService({ hostId: host.id, period: "weekly" });
    assert.equal(res.rankings[0].coins, 18);
    assert.equal(res.rankings[0].coinsSpent, 30);
});

test("viewer 7-day contribution: spent counts combo quantity, points summed, non-uuid ids skipped", async () => {
    const host = await makeUser();
    const fan = await makeUser();
    const other = await makeUser();
    const gift = await makeGift(10);
    await gt(fan.id, host.id, gift.id, { coinCost: 10, quantity: 50 });                       // 500 / 300 pts
    await gt(fan.id, host.id, gift.id, { coinCost: 70, context: "LUCKY_SINGLE", points: 2 }); // 70 / 2 pts
    await gt(fan.id, other.id, gift.id, { coinCost: 999, context: "direct" });                // other host

    const since = new Date(Date.now() - 7 * 86_400_000);
    const m = await queryViewerSpend(prisma, { hostId: host.id, viewerIds: [fan.id, "guest_123"], since });
    assert.deepEqual(m.get(fan.id), { spent: 570, points: 302 });
    assert.equal(m.size, 1);
    assert.equal((await queryViewerSpend(prisma, { hostId: host.id, viewerIds: ["guest_1"], since })).size, 0);
});

test("room viewer list orders by 7-day host points, not coins spent", async () => {
    const host = await makeUser();
    const normal = await makeUser();
    const lucky = await makeUser();
    const gift = await makeGift(10);
    await gt(normal.id, host.id, gift.id, { coinCost: 1000, quantity: 1, points: 600 });
    await gt(lucky.id, host.id, gift.id, { coinCost: 5000, context: "LUCKY_SINGLE", points: 200 });

    const viewers = await live.sortRoomViewersService({ hostUserId: host.id, viewerIds: [lucky.id, normal.id] });
    assert.deepEqual(viewers.map(v => [v.id, v.points7d, v.coins7d]), [
        [normal.id, 600, 1000],
        [lucky.id, 200, 5000],
    ]);
});
