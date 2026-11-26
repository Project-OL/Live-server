/**
 * Fans ranking + viewer contribution rank by coins actually SPENT (2026-11-26).
 * Normal live gifts store the unit price with `quantity` beside it; every other context stores
 * the total. Runs against the throwaway Postgres (tests/money/docker-compose.yml).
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

test("50 x 10-coin combo outranks 1 x 100-coin gift; coins = spent, hostPoints = host share", async () => {
    const host = await makeUser();
    const comboFan = await makeUser();
    const singleFan = await makeUser();
    const g10 = await makeGift(10);
    const g100 = await makeGift(100);

    await gt(comboFan.id, host.id, g10.id, { coinCost: 10, quantity: 50, points: 300 });
    await gt(singleFan.id, host.id, g100.id, { coinCost: 100, quantity: 1, points: 60 });

    const res = await live.getFansRankingService({ hostId: host.id, period: "weekly", currentUserId: singleFan.id });
    assert.deepEqual(res.rankings.map(r => [r.userId, r.rank, r.coins, r.hostPoints]), [
        [comboFan.id, 1, 500, 300],
        [singleFan.id, 2, 100, 60],
    ]);
    assert.deepEqual(res.myRank, { rank: 2, coins: 100, hostPoints: 60 });
});

test("lucky, video-call and chat rows count their stored total once (no quantity multiply)", async () => {
    const host = await makeUser();
    const lucky = await makeUser();
    const vc = await makeUser();
    const chat = await makeUser();
    const gift = await makeGift(100, { isLucky: true });

    await gt(lucky.id, host.id, gift.id, { coinCost: 1000, quantity: 10, points: 40, context: "LUCKY_COMBO" });
    await gt(vc.id, host.id, gift.id, { coinCost: 300, quantity: 3, points: 180, context: "video_call" });
    await gt(chat.id, host.id, gift.id, { coinCost: 200, quantity: 1, points: 120, context: "direct" });

    const res = await live.getFansRankingService({ hostId: host.id, period: "monthly" });
    assert.deepEqual(res.rankings.map(r => [r.userId, r.coins, r.hostPoints]), [
        [lucky.id, 1000, 40],
        [vc.id, 300, 180],
        [chat.id, 200, 120],
    ]);
    assert.equal(res.myRank.rank, null, "no viewer -> no rank");
});

test("ties break on host points; Mystery VIPs are hidden and not counted in My Rank", async () => {
    const host = await makeUser();
    const a = await makeUser();
    const b = await makeUser();
    const mystery = await makeUser();
    const me = await makeUser();
    const gift = await makeGift(10);
    await prisma.user.update({ where: { id: mystery.id }, data: { privacyMysteryRank: true, vipSubscriptionActive: true } });

    await gt(a.id, host.id, gift.id, { coinCost: 10, quantity: 20, points: 100 });      // 200 spent
    await gt(b.id, host.id, gift.id, { coinCost: 200, context: "LUCKY_SINGLE", points: 8 }); // 200 spent
    await gt(mystery.id, host.id, gift.id, { coinCost: 10, quantity: 90 });             // 900, hidden
    await gt(me.id, host.id, gift.id, { coinCost: 10, quantity: 5 });                   // 50

    const res = await live.getFansRankingService({ hostId: host.id, period: "weekly", currentUserId: me.id });
    assert.deepEqual(res.rankings.map(r => r.userId), [a.id, b.id, me.id], "mystery left out, tie -> more host points first");
    assert.deepEqual(res.rankings.map(r => r.rank), [1, 2, 3]);
    assert.equal(res.myRank.rank, 3);

    // The Mystery VIP still sees their own place, ahead of everyone.
    const own = await live.getFansRankingService({ hostId: host.id, period: "weekly", currentUserId: mystery.id });
    assert.deepEqual(own.myRank, { rank: 1, coins: 900, hostPoints: 540 });
});

test("My Rank outside the top 50 uses the same spend rule", async () => {
    const host = await makeUser();
    const gift = await makeGift(10);
    for (let i = 0; i < 50; i++) {
        const fan = await makeUser();
        await gt(fan.id, host.id, gift.id, { coinCost: 10, quantity: 10 + i }); // 100..590 spent
    }
    const me = await makeUser();
    await gt(me.id, host.id, gift.id, { coinCost: 10, quantity: 9 });              // 90 spent: last
    const res = await live.getFansRankingService({ hostId: host.id, period: "weekly", currentUserId: me.id });
    assert.equal(res.rankings.length, 50);
    assert.equal(res.rankings[0].coins, 590);
    assert.deepEqual(res.myRank, { rank: 51, coins: 90, hostPoints: 54 });
});

test("period window: rows before the start are left out", async () => {
    const host = await makeUser();
    const fan = await makeUser();
    const gift = await makeGift(10);
    await gt(fan.id, host.id, gift.id, { coinCost: 10, quantity: 10, at: new Date(Date.now() - 8 * 86_400_000) });
    await gt(fan.id, host.id, gift.id, { coinCost: 10, quantity: 3 });
    const res = await live.getFansRankingService({ hostId: host.id, period: "weekly" });
    assert.equal(res.rankings[0].coins, 30);
});

test("viewer 7-day contribution counts combo quantity and skips non-uuid ids", async () => {
    const host = await makeUser();
    const fan = await makeUser();
    const other = await makeUser();
    const gift = await makeGift(10);
    await gt(fan.id, host.id, gift.id, { coinCost: 10, quantity: 50 });
    await gt(fan.id, host.id, gift.id, { coinCost: 70, context: "LUCKY_SINGLE" });
    await gt(fan.id, other.id, gift.id, { coinCost: 999, context: "direct" }); // other host

    const since = new Date(Date.now() - 7 * 86_400_000);
    const m = await queryViewerSpend(prisma, { hostId: host.id, viewerIds: [fan.id, "guest_123"], since });
    assert.equal(m.get(fan.id), 570);
    assert.equal(m.size, 1);
    assert.equal((await queryViewerSpend(prisma, { hostId: host.id, viewerIds: ["guest_1"], since })).size, 0);
});
