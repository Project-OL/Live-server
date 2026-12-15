import { callerCoinsPerMinute, getVideoCallHostShareBp } from '../../services/callRate.service.js';
import express from 'express';
import fs from 'fs';
import auth from '../../middlewares/authMiddleware.js';
import prisma from '../../config/prisma.js';
import { createLiveSchema, sendMessageSchema } from '../../validations/validationLive.js';
import { recordStreamHeartbeat } from '../service/serviceHeartbeat.js';
import {
    LIVE_FAILURE_KINDS,
    recordLiveFailure,
    recordClientEvent,
    allowClientFailureReport,
    CLIENT_EVENTS_MAX_BATCH,
    CLIENT_EVENTS_RATE_PER_MIN
} from '../../services/liveFailureLog.service.js';
import { hostStreamFacts, livekitCause } from '../../services/livekitEvents.service.js';
import { disconnectMeta } from '../../services/socketDisconnect.service.js';
import { rejoinTokenService } from '../../services/rejoinToken.service.js';

import {
    fastGoLiveStreamService,
    endLiveStreamService,
    getLiveStreamsService,
    getLiveStreamService,
    getHostProfileService,
    getUserPrivacyService,
    generateStreamHostToken,
    generateStreamViewerToken,
    isStreamAdminService,
    promoteDemoteAdminService,
    kickUserService,
    isUserKickedService,
    setStreamPasswordService,
    getStreamPasswordService,
    getMicPermissionService,
    setChatPermissionService,
    getChatPermissionService,
    getSheetUsersService,
    sendStreamGiftService,
    followUserService,
    unfollowUserService,
    checkFollowStatusService,
    sendGlobalMessageService,
    verifyStreamFrameService,
    getGiftGalleryTargetsService,
    reportFakeLiveService,
    getUserEffectSettingsService,
    updateUserEffectSettingsService,
    getFansRankingService,
    sortRoomViewersService,
    startLocalHlsEgressService,
    getHostStatsService,
    getGiftInfoService,
    isLuckyGift
} from '../service/serviceLive.js';
import { sendLuckyGiftService } from '../service/serviceLuckyGift.js';
import { withLuckyEmitOnce } from '../../modules/luckyGift/emitDedupe.js';
import { withSheetPublicIds } from '../service/roomPublicId.js';
import { viewerPlayback } from '../service/liveHlsMode.js';
import { awayStreamIds } from '../service/hostAway.js';
import { applyClientLifecycleEvents } from '../service/hostBackgroundEnd.js';
import { liveStateForJoin } from '../service/liveState.js';
import { getNetRules } from '../service/netRules.js';
import { prefetchTokensService, PREFETCH_MAX_IDS } from '../service/prefetchTokens.js';
import { livekitRoomService } from '../service/livekitPresence.js';
import { partyService, PARTY_ROOM_TYPE, VIDEO_ROOM_TYPE } from '../../party/partyService.js';
import { validateGiftTargets, sendGiftToTargets, classifyGiftError } from '../../party/partyGifts.js';
import { clientInfoFromReq, isPartyCapable, APP_UPDATE_REQUIRED, APP_UPDATE_MESSAGE } from '../../party/partyClient.js';
import { withGiftThumbnail } from '../../utils/giftImage.js';
import { getActiveGiftCatalogPage, GIFT_CATALOG_PAGE_SIZE } from '../../services/giftCatalog.service.js';
import { isUserRestrictedFast } from '../service/serviceAdmin.js';
import {
    sendMessageService,
    getMessagesService,
    joinStreamService,
    leaveStreamService,
    getViewerCountService,
    SYSTEM_SENDER_ID,
    getOrCreateSessionAlias,
    removeSessionAlias
} from '../service/serviceMessage.js';
import { broadcastToStream, forceLeaveRoom, broadcastGlobalMessage } from '../service/socket-live-service.js';
import { getIO } from '../../socket/index.js';
import { client as redisClient } from '../../config/redis.js';
import { WalletCurrencyType } from '@prisma/client';
import { getOrCreateWallet, getFastCoinBalance } from '../../modules/videoCall/service.js';
import {
    readCoinBalanceCacheForDisplay,
    writeCoinBalanceCache
} from '../../services/walletBalance.service.js';
import { clientMessage } from '../../utils/clientError.js';

const router = express.Router();

const syncAndGetActiveViewerIds = async (streamId) => {
    let activeUserIds = [];
    try {
        if (redisClient.isOpen) {
            activeUserIds = await redisClient.sMembers(`stream:active:${streamId}`);
        }
    } catch (err) {
        console.error("Failed to fetch active viewers from Redis:", err.message);
    }

    const io = getIO();
    if (io) {
        try {
            const clients = io.sockets.adapter.rooms.get(streamId);
            if (clients && clients.size > 0) {
                const streamObj = await getLiveStreamService({ id: streamId });
                const hostId = streamObj ? streamObj.userId : null;

                const socketUserIds = [];
                for (const clientId of clients) {
                    const clientSocket = io.sockets.sockets.get(clientId);
                    if (clientSocket && clientSocket.data && clientSocket.data.userId) {
                        const clientUserId = clientSocket.data.userId;
                        if (hostId && clientUserId === hostId) continue;
                        socketUserIds.push(clientUserId);
                    }
                }

                // Set lookup: includes() here was O(viewers²) per join (~4M compares at 2,000 viewers).
                const activeSet = new Set(activeUserIds);
                const missingIds = socketUserIds.filter(id => !activeSet.has(id));
                if (missingIds.length > 0 && redisClient.isOpen) {
                    await redisClient.sAdd(`stream:active:${streamId}`, missingIds);
                    activeUserIds = [...activeUserIds, ...missingIds];
                }
            }
        } catch (socketErr) {
            console.error("Socket room fallback sync failed:", socketErr.message);
        }
    }

    return activeUserIds;
};

/**
 * Party rooms: one sorted audience list per room per node. Building it reads and sorts a card for every listener;
 * doing that on every join / detail / audience page made concurrent joins into a 2,000-listener room block the event
 * loop for seconds (load test 2026-12-07). So:
 *   - concurrent callers share one in-flight build (single-flight), and
 *   - rooms with >= PARTY_AUDIENCE_CACHE_MIN listeners (default 200) reuse a finished list for
 *     PARTY_AUDIENCE_LIST_TTL_MS (default 2 s). Smaller rooms are cheap to rebuild and stay exact.
 */
const AUDIENCE_LIST_TTL_MS = Math.max(0, Number(process.env.PARTY_AUDIENCE_LIST_TTL_MS ?? 2000));
const AUDIENCE_CACHE_MIN = Math.max(0, Number(process.env.PARTY_AUDIENCE_CACHE_MIN ?? 200));
const audienceLists = new Map(); // streamId -> { at, promise, size (null while building) }
export const sortedPartyAudience = (stream) => {
    const sid = stream.streamId;
    const at = Date.now();
    const hit = audienceLists.get(sid);
    if (hit && (hit.size === null || (hit.size >= AUDIENCE_CACHE_MIN && at - hit.at < AUDIENCE_LIST_TTL_MS))) return hit.promise;
    for (const [k, v] of audienceLists) if (v.size !== null && at - v.at >= AUDIENCE_LIST_TTL_MS) audienceLists.delete(k);
    const entry = { at, size: null };
    entry.promise = syncAndGetActiveViewerIds(sid)
        .then((viewerIds) => sortRoomViewersService({ hostUserId: stream.userId, streamId: sid, viewerIds }));
    entry.promise.then(
        (list) => { entry.size = list.length; },
        () => { if (audienceLists.get(sid) === entry) audienceLists.delete(sid); }
    );
    audienceLists.set(sid, entry);
    return entry.promise;
};

/** Client context the app sends with go-live / join, kept on failure events. */
const clientMeta = (req) => ({
    network: req.body?.network,
    platform: req.body?.platform,
    appVersion: req.body?.appVersion || req.headers['x-app-version'],
    ua: req.headers['user-agent']
});

const fastGoLiveStream = async (req, res) => {
    try {
        const banRestriction = await isUserRestrictedFast(req.userId, 'LIVE_STREAM_START_BAN');
        if (banRestriction) {
            recordLiveFailure({
                kind: LIVE_FAILURE_KINDS.GO_LIVE_REJECTED,
                userId: req.userId,
                status: 403,
                code: 'LIVE_STREAM_START_BANNED',
                message: `Banned until ${new Date(banRestriction.restrictedUntil).toISOString()}`,
                meta: clientMeta(req)
            });
            const untilIso = new Date(banRestriction.restrictedUntil).toISOString();
            const formattedTime = new Date(banRestriction.restrictedUntil).toLocaleString('en-IN', {
                timeZone: 'Asia/Kolkata',
                day: '2-digit',
                month: 'short',
                year: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
                hour12: true
            });
            return res.status(403).json({
                success: false,
                code: 'LIVE_STREAM_START_BANNED',
                message: `You are banned from starting a live stream until ${formattedTime}`,
                restrictedUntil: untilIso
            });
        }

        const value = await createLiveSchema.validateAsync(req.body);

        const result = await fastGoLiveStreamService({
            userId: req.userId,
            title: value.title,
            heading: value.heading,
            isCameraOn: req.body.isCameraOn,
            roomType: value.roomType || 'VIDEO'
        });

        return res.status(201).json({
            success: true,
            data: result.stream,
            token: result.token,
            // Party rooms only: seats + the host's view (additive; absent for video lives).
            ...(result.party ? { party: result.party } : {})
        });
    } catch (error) {
        recordLiveFailure({
            kind: LIVE_FAILURE_KINDS.GO_LIVE_REJECTED,
            userId: req.userId,
            status: 400,
            code: error.isJoi ? 'VALIDATION' : 'GO_LIVE_ERROR',
            message: clientMessage(error),
            meta: clientMeta(req)
        });
        return res.status(400).json({
            success: false,
            message: clientMessage(error)
        });
    }
};



/** A host end this soon after go-live, with no video ever published, is a failed go-live. */
const ABANDON_WINDOW_MS = 30_000;

/**
 * BE-07: on 24 Oct three failed go-lives (12-18 s, the app restarting) were recorded only as
 * MANUAL_USER_END. Record them as GOLIVE_ABANDONED with what LiveKit saw and how the socket closed.
 */
const recordAbandonedGoLive = async (stream, req) => {
    if (stream.roomType === PARTY_ROOM_TYPE) return; // audio-only: "no video" is normal
    const startedAt = new Date(stream.startedAt || stream.createdAt).getTime();
    const endedAt = new Date(stream.endedAt || Date.now()).getTime();
    const ageMs = endedAt - startedAt;
    if (!(ageMs >= 0 && ageMs < ABANDON_WINDOW_MS)) return;
    const facts = await hostStreamFacts(stream.streamId, stream.userId);
    if (facts.publishedVideo) return;
    recordLiveFailure({
        kind: LIVE_FAILURE_KINDS.GOLIVE_ABANDONED,
        userId: stream.userId,
        streamId: stream.streamId,
        role: 'host',
        code: 'GOLIVE_ABANDONED',
        message: `Host ended the stream ${Math.round(ageMs / 1000)} s after going live without publishing video.`,
        meta: { ageMs, livekit: livekitCause(facts), ...clientMeta(req), ...(await disconnectMeta(stream.userId)) },
    });
};

const endLiveStream = async (req, res) => {
    try {
        const result = await endLiveStreamService({
            id: req.params.id,
            userId: req.userId,
            reason: "MANUAL_USER_END"
        });

        // Broadcast rich summary payload to all viewers in stream room
        broadcastToStream(result.stream.streamId, "stream_ended", result.summary);

        if (!result.alreadyEnded && !result.redisOnly) {
            recordAbandonedGoLive(result.stream, req).catch(() => { });
        }

        return res.json({
            success: true,
            data: result.stream,
            summary: result.summary
        });
    } catch (error) {
        return res.status(400).json({
            success: false,
            message: clientMessage(error)
        });
    }
};

const joinLiveStream = async (req, res) => {
    const joinFailed = (status, code, message, streamId = req.params.id) =>
        recordLiveFailure({
            kind: LIVE_FAILURE_KINDS.JOIN_REJECTED,
            userId: req.userId,
            streamId,
            status,
            code,
            message,
            meta: clientMeta(req)
        });
    try {
        const targetId = req.params.id;

        // Batch Step 1: Parallel lookup for stream info, user privacy, kick status, and stream password
        const [stream, kickTtl, streamPassword, userPrivacy] = await Promise.all([
            getLiveStreamService({ id: targetId }),
            isUserKickedService({ streamId: targetId, userId: req.userId }),
            getStreamPasswordService({ streamId: targetId }),
            getUserPrivacyService({ userId: req.userId })
        ]);

        if (!stream) {
            joinFailed(404, 'STREAM_NOT_FOUND', 'Stream not found');
            return res.status(404).json({ success: false, message: "Stream not found" });
        }
        if (!stream.isLive) {
            joinFailed(400, 'STREAM_NOT_LIVE', 'Stream is not live', stream.streamId);
            return res.status(400).json({ success: false, message: "Stream is not live" });
        }

        if (kickTtl !== null) {
            const minutesLeft = Math.ceil(kickTtl / 60);
            joinFailed(403, 'KICKED', `Kicked; ${minutesLeft} minute(s) left`, stream.streamId);
            return res.status(403).json({
                success: false,
                message: `You have been kicked from this stream and cannot join. Try again in ${minutesLeft} minute(s).`
            });
        }

        if (req.userId !== stream.userId && streamPassword) {
            const { password } = req.body || {};
            if (!password || password !== streamPassword) {
                joinFailed(401, 'BAD_PASSWORD', 'Incorrect stream password', stream.streamId);
                return res.status(401).json({ success: false, message: "Incorrect stream password" });
            }
        }

        const { username, isStealth } = userPrivacy;
        const isParty = stream.roomType === PARTY_ROOM_TYPE;

        // Release gate: app builds without a party screen would open it as a black video room.
        if (isParty && req.userId !== stream.userId && !isPartyCapable(clientInfoFromReq(req))) {
            joinFailed(426, APP_UPDATE_REQUIRED, 'Party room needs a newer app', stream.streamId);
            return res.status(426).json({ success: false, code: APP_UPDATE_REQUIRED, message: APP_UPDATE_MESSAGE });
        }

        // Ops-only safety valve for the single SFU (unset = unlimited). Rejoins and the host always pass.
        const maxListeners = Number(process.env.PARTY_MAX_LISTENERS || 0);
        if (isParty && maxListeners > 0 && req.userId !== stream.userId && redisClient.isOpen) {
            const [count, already] = await Promise.all([
                redisClient.sCard(`stream:active:${stream.streamId}`),
                redisClient.sIsMember(`stream:active:${stream.streamId}`, req.userId),
            ]);
            if (!already && Number(count) >= maxListeners) {
                joinFailed(403, 'ROOM_FULL', `Party listener cap ${maxListeners}`, stream.streamId);
                return res.status(403).json({ success: false, code: "ROOM_FULL", message: "This party room is full. Please try again later." });
            }
        }

        // Batch Step 2: Parallel execution for Token, Redis Join, Active Viewers, Host Profile & Permissions
        const [token, _, viewerIds, host, micPermissionRequired, chatPermissionMode, liveState, netRules] = await Promise.all([
            // Party: the role comes from the seats (listener / speaker / host), never from the app.
            isParty ? partyService.token(stream.streamId, req.userId) : generateStreamViewerToken(stream.streamId, req.userId),
            joinStreamService({ streamId: stream.streamId, userId: req.userId }),
            isParty ? Promise.resolve([]) : syncAndGetActiveViewerIds(stream.streamId),
            getHostProfileService({ hostUserId: stream.userId }),
            getMicPermissionService({ streamId: stream.streamId }),
            getChatPermissionService({ streamId: stream.streamId }),
            // LIVE-71: what the host is doing right now, and the app's network-warning rule.
            isParty ? Promise.resolve(null) : liveStateForJoin(stream.streamId).catch(() => null),
            getNetRules().catch(() => null)
        ]);

        if (!isParty && !isStealth && req.userId !== stream.userId && !viewerIds.includes(req.userId)) {
            viewerIds.push(req.userId);
        }

        // Party: the shared per-room list (may be up to the TTL old); the joiner is counted even if not in it yet.
        const viewers = isParty
            ? await sortedPartyAudience(stream)
            : await sortRoomViewersService({
                hostUserId: stream.userId,
                streamId: stream.streamId,
                viewerIds
            });

        const joinerMissing = isParty && !isStealth && req.userId !== stream.userId && !viewers.some((v) => v.id === req.userId);
        const finalViewerCount = viewers.length + (joinerMissing ? 1 : 0);
        const cdnDomain = process.env.CDN_DOMAIN;

        // HLS for 51+ only with LIVE_HLS_SWITCH=on (the shipped app can't play it; see liveHlsMode.js).
        // Party rooms are audio over WebRTC for everyone (listeners are hidden, so no HLS needed).
        const { mode, hlsUrl, prewarm } = isParty
            ? { mode: 'webrtc', hlsUrl: null, prewarm: false }
            : viewerPlayback({
                viewerCount: finalViewerCount,
                isHost: req.userId === stream.userId,
                streamId: stream.streamId,
                cdnDomain
            });

        // 🟢 Pre-trigger Egress when 47th Viewer joins so HLS segments are 100% pre-generated for 51st Viewer
        if (prewarm && redisClient.isOpen) {
            const egressKey = `stream:egress:${stream.streamId}`;
            redisClient.get(egressKey).then(async (activeEgressId) => {
                if (!activeEgressId) {
                    const newEgressId = await startLocalHlsEgressService(stream.streamId);
                    if (newEgressId) {
                        await redisClient.set(egressKey, newEgressId, { EX: 86400 });
                    }
                }
            }).catch(err => console.error("Egress pre-warm error:", err.message));
        }

        if (isStealth) {
            getOrCreateSessionAlias(stream.streamId, req.userId).catch(() => { });
            console.log(`[REST Join] Stealth VIP User ${req.userId} joined room ${stream.streamId} silently.`);
        }

        const streamData = {
            ...stream,
            acceptVideoCalls: host?.acceptVideoCalls ?? true,
            isVideoCallEnabled: host?.acceptVideoCalls ?? true,
            videoCallPricePerMin: host?.videoCallPricePerMin ?? 1800,
            videoCallCoinsPerMin: host?.videoCallCoinsPerMin ?? null
        };

        return res.json({
            success: true,
            mode,
            token,
            hlsUrl,
            stream: streamData,
            viewerCount: finalViewerCount,
            viewers: isParty ? viewers.slice(0, AUDIENCE_PAGE_DEFAULT) : viewers,
            host,
            micPermissionRequired,
            chatPermissionMode,
            ...(liveState ? { liveState } : {}),
            ...(netRules ? { netRules } : {}),
            ...(isParty ? {
                party: await partyService.roomView(stream.streamId, req.userId).catch(() => null),
                audienceCount: finalViewerCount,
                audienceNextCursor: finalViewerCount > AUDIENCE_PAGE_DEFAULT ? AUDIENCE_PAGE_DEFAULT : null,
            } : {})
        });
    } catch (error) {
        joinFailed(400, 'JOIN_ERROR', error.message);
        return res.status(400).json({
            success: false,
            message: clientMessage(error)
        });
    }
};

const leaveLiveStream = async (req, res) => {
    try {
        const stream = await getLiveStreamService({ id: req.params.id });
        if (!stream) {
            return res.status(404).json({ success: false, message: "Stream not found" });
        }

        await leaveStreamService({ streamId: stream.streamId, userId: req.userId });

        const viewerCount = await getViewerCountService({ streamId: stream.streamId });

        let username = "Guest";
        let isStealth = false;
        const user = await prisma.user.findUnique({
            where: { id: req.userId },
            select: {
                username: true,
                privacyMysteryLive: true,
                vipSubscriptionActive: true
            }
        });
        if (user) {
            username = user.username;
            isStealth = Boolean(user.privacyMysteryLive && user.vipSubscriptionActive);
        }

        await removeSessionAlias(stream.streamId, req.userId);
        console.log(`[REST Leave] User ${req.userId} left room ${stream.streamId} silently.`);

        return res.json({
            success: true,
            viewerCount
        });
    } catch (error) {
        return res.status(400).json({
            success: false,
            message: clientMessage(error)
        });
    }
};

const getLiveStreams = async (req, res) => {
    try {
        const page = parseInt(req.query.page, 10) || 1;
        const limit = parseInt(req.query.limit, 10) || 20;
        let country = req.query.country || null;
        const type = req.query.type || null;
        const followingOnly = type === 'following' || req.query.following === 'true';
        const nearbyOnly = type === 'nearby' || req.query.nearby === 'true' || Boolean((req.query.lat || req.query.latitude) && (req.query.lng || req.query.longitude));
        const userLat = req.query.lat || req.query.latitude || null;
        const userLng = req.query.lng || req.query.longitude || null;
        const minKm = parseFloat(req.query.minKm) || 9;
        const maxKm = parseFloat(req.query.maxKm) || 40;

        // Default to logged-in user's own country if no explicit country, following, or nearby filter is provided
        if (!country && !followingOnly && !nearbyOnly && req.userId) {
            const currentUser = await prisma.user.findUnique({
                where: { id: req.userId },
                select: { country: true }
            });
            if (currentUser && currentUser.country) {
                country = currentUser.country;
            }
        }

        const { streams: listed, total, page: currentPage, limit: currentLimit, totalPages, ranked } = await getLiveStreamsService({
            page,
            limit,
            country,
            followerUserId: req.userId,
            followingOnly,
            nearbyOnly,
            userLat,
            userLng,
            minKm,
            maxKm,
            roomType: req.query.roomType || 'VIDEO'
        });
        // #2: a live whose host is inside the host-away grace has no picture: leave it out of the
        // list until the host is back (a page can come back a little short; such lives are rare).
        const away = await awayStreamIds((listed || []).map((s) => s.streamId || s.id));
        const streams = away.size ? listed.filter((s) => !away.has(String(s.streamId || s.id))) : listed;
        if (!streams || streams.length === 0) {
            return res.json({
                success: true,
                data: [],
                pagination: {
                    page: currentPage,
                    limit: currentLimit,
                    totalPages: 0
                }
            });
        }

        const hostUserIds = [...new Set(streams.map(s => s.userId).filter(Boolean))];
        const streamIds = streams.map(s => s.streamId).filter(Boolean);

        const [hostUsers, videoCallSettingsList] = await Promise.all([
            hostUserIds.length > 0 ? prisma.user.findMany({
                where: { id: { in: hostUserIds } },
                select: { id: true, country: true, admin_tags: true }
            }) : [],
            hostUserIds.length > 0 ? prisma.videoCallSettings.findMany({
                where: { userId: { in: hostUserIds } },
                select: { userId: true, pricePerMin: true, acceptVideoCalls: true }
            }) : []
        ]);
        const hostCountryMap = new Map(hostUsers.map(u => [u.id, u.country || null]));
        const hostAdminTagsMap = new Map(hostUsers.map(u => [u.id, u.admin_tags || []]));
        const videoCallSettingsMap = new Map(videoCallSettingsList.map(s => [s.userId, s]));

        const passwordKeys = streamIds.map(sId => `stream:password:${sId}`);
        const passwords = passwordKeys.length > 0 ? await redisClient.mGet(passwordKeys) : [];
        const passwordMap = new Map();
        streamIds.forEach((sId, index) => {
            passwordMap.set(sId, passwords[index]);
        });

        const getHostTagPriority = (tags = []) => {
            if (!Array.isArray(tags) || tags.length === 0) return 3;
            const normalized = tags.map(t => String(t).toLowerCase().trim());
            const isCelebrity = normalized.some(t => t.includes('celebrity host') || t === 'celebrity');
            const isRoyal = normalized.some(t => t.includes('royal host') || t === 'royal');
            if (isCelebrity) return 1;
            if (isRoyal) return 2;
            return 3;
        };

        const callHostShareBp = await getVideoCallHostShareBp(); // F10: read once per list
        const data = streams.map((stream) => {
            const password = passwordMap.get(stream.streamId);
            const callSettings = videoCallSettingsMap.get(stream.userId);
            const acceptVideoCalls = callSettings ? callSettings.acceptVideoCalls !== false : true;
            const pricePerMin = callSettings?.pricePerMin || 1800;
            const coinsPerMin = Number(callerCoinsPerMinute(pricePerMin, callHostShareBp)); // F10
            const adminTags = hostAdminTagsMap.get(stream.userId) || [];

            return {
                ...stream,
                hostAvatar: stream.coverImageUrl || null,
                hostCountry: hostCountryMap.get(stream.userId) || null,
                adminTags,
                isPasswordProtected: !!password,
                acceptVideoCalls,
                isVideoCallEnabled: acceptVideoCalls,
                videoCallPricePerMin: pricePerMin,
                videoCallCoinsPerMin: acceptVideoCalls ? coinsPerMin : null
            };
        });

        // Priority Sorting: 'celebrity host' (Priority 1) -> 'royal host' (Priority 2) -> Normal Hosts (Priority 3)
        // LIVE-71: a ranked list is already in its final order (health, tag, viewers, newest).
        if (!ranked) data.sort((a, b) => {
            const priorityA = getHostTagPriority(a.adminTags);
            const priorityB = getHostTagPriority(b.adminTags);
            if (priorityA !== priorityB) {
                return priorityA - priorityB;
            }
            return 0;
        });

        return res.json({
            success: true,
            data,
            pagination: {
                page: currentPage,
                limit: currentLimit,
                totalPages
            }
        });
    } catch (error) {
        return res.status(400).json({
            success: false,
            message: clientMessage(error)
        });
    }
};

const getLiveStream = async (req, res) => {
    try {
        const stream = await getLiveStreamService({ id: req.params.id });
        if (!stream) {
            return res.status(404).json({ success: false, message: "Stream not found" });
        }

        const isPartyRoom = stream.roomType === PARTY_ROOM_TYPE;
        const [viewerIds, host, password, sheetUsers, micPermissionRequired, chatPermissionMode] = await Promise.all([
            isPartyRoom ? Promise.resolve([]) : syncAndGetActiveViewerIds(stream.streamId),
            getHostProfileService({ hostUserId: stream.userId }),
            getStreamPasswordService({ streamId: stream.streamId }),
            // publicId lets the app's seat user card open a DM.
            getSheetUsersService({ streamId: stream.streamId })
                .then((users) => withSheetPublicIds(users, getUserPrivacyService)),
            getMicPermissionService({ streamId: stream.streamId }),
            getChatPermissionService({ streamId: stream.streamId })
        ]);

        const isPasswordProtected = !!password;

        const viewers = isPartyRoom
            ? await sortedPartyAudience(stream)
            : await sortRoomViewersService({
                hostUserId: stream.userId,
                streamId: stream.streamId,
                viewerIds
            });

        const streamData = {
            ...stream,
            acceptVideoCalls: host?.acceptVideoCalls ?? true,
            isVideoCallEnabled: host?.acceptVideoCalls ?? true,
            videoCallPricePerMin: host?.videoCallPricePerMin ?? 1800,
            videoCallCoinsPerMin: host?.videoCallCoinsPerMin ?? null
        };

        // Party rooms can have thousands of listeners: the detail carries the top page only and the
        // rest comes from GET /:id/audience?cursor= (same order).
        const isParty = stream.roomType === PARTY_ROOM_TYPE;
        const shownViewers = isParty ? viewers.slice(0, AUDIENCE_PAGE_DEFAULT) : viewers;

        const responseData = {
            success: true,
            data: streamData,
            viewerCount: viewers.length,
            viewers: shownViewers,
            host,
            acceptVideoCalls: host?.acceptVideoCalls ?? true,
            isVideoCallEnabled: host?.acceptVideoCalls ?? true,
            videoCallPricePerMin: host?.videoCallPricePerMin ?? 1800,
            videoCallCoinsPerMin: host?.videoCallCoinsPerMin ?? null,
            isPasswordProtected,
            micPermissionRequired,
            chatPermissionMode,
            sheetUsers
        };

        if (req.userId === stream.userId) {
            responseData.roomPassword = password || "";
        }
        if (isParty) {
            responseData.party = await partyService.roomView(stream.streamId, req.userId).catch(() => null);
            responseData.audienceCount = viewers.length;
            responseData.audienceNextCursor = viewers.length > shownViewers.length ? shownViewers.length : null;
        }

        return res.json(responseData);
    } catch (error) {
        return res.status(400).json({
            success: false,
            message: clientMessage(error)
        });
    }
};

const AUDIENCE_PAGE_DEFAULT = 50;
const AUDIENCE_PAGE_MAX = 100;

/**
 * GET /:id/audience?cursor=&limit= : the room's viewers in the room-detail order, one page at a
 * time (party rooms; works for video lives too). `cursor` = offset from the previous page's
 * `nextCursor` (null on the last page).
 */
const getAudience = async (req, res) => {
    try {
        const stream = await getLiveStreamService({ id: req.params.id });
        if (!stream) {
            return res.status(404).json({ success: false, message: "Stream not found" });
        }
        const cursor = Math.max(0, Number.parseInt(req.query.cursor, 10) || 0);
        const limit = Math.min(AUDIENCE_PAGE_MAX, Math.max(1, Number.parseInt(req.query.limit, 10) || AUDIENCE_PAGE_DEFAULT));
        const viewers = stream.roomType === PARTY_ROOM_TYPE
            ? await sortedPartyAudience(stream)
            : await sortRoomViewersService({ hostUserId: stream.userId, streamId: stream.streamId, viewerIds: await syncAndGetActiveViewerIds(stream.streamId) });
        const page = viewers.slice(cursor, cursor + limit);
        const next = cursor + page.length;
        return res.json({
            success: true,
            streamId: stream.streamId,
            count: viewers.length,
            viewers: page,
            nextCursor: next < viewers.length ? next : null
        });
    } catch (error) {
        return res.status(400).json({ success: false, message: clientMessage(error) });
    }
};

const sendMessage = async (req, res) => {
    try {
        const chatMute = await isUserRestrictedFast(req.userId, 'LIVE_CHAT_MUTE');
        if (chatMute) {
            const untilIso = new Date(chatMute.restrictedUntil).toISOString();
            const formattedTime = new Date(chatMute.restrictedUntil).toLocaleString('en-IN', {
                timeZone: 'Asia/Kolkata',
                day: '2-digit',
                month: 'short',
                year: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
                hour12: true
            });
            return res.status(403).json({
                success: false,
                code: 'LIVE_CHAT_MUTED',
                message: `You are muted from sending messages in live stream until ${formattedTime}`,
                restrictedUntil: untilIso
            });
        }

        const value = await sendMessageSchema.validateAsync(req.body);

        const stream = await getLiveStreamService({ id: req.params.id });
        if (!stream) {
            return res.status(404).json({ success: false, message: "Stream not found" });
        }

        const messageData = await sendMessageService({
            streamId: stream.streamId,
            senderId: req.userId,
            message: value.message,
            replyToMessageId: value.replyToMessageId,
            replyToUserId: value.replyToUserId,
            replyToUsername: value.replyToUsername,
            replyToText: value.replyToText
        });

        broadcastToStream(stream.streamId, "new_message", messageData);

        return res.status(201).json({
            success: true,
            data: messageData
        });
    } catch (error) {
        return res.status(400).json({
            success: false,
            message: clientMessage(error)
        });
    }
};

const getMessages = async (req, res) => {
    try {
        const stream = await getLiveStreamService({ id: req.params.id });
        if (!stream) {
            return res.status(404).json({ success: false, message: "Stream not found" });
        }

        const filter = req.query.filter || (req.query.chatsOnly === "true" ? "chat" : "all");
        const messages = await getMessagesService({
            streamId: stream.streamId,
            filter,
            chatsOnly: req.query.chatsOnly === "true"
        });

        return res.json({
            success: true,
            data: messages
        });
    } catch (error) {
        return res.status(400).json({
            success: false,
            message: clientMessage(error)
        });
    }
};

const toggleAdminStatus = async (req, res) => {
    try {
        const stream = await getLiveStreamService({ id: req.params.id });
        if (!stream) {
            return res.status(404).json({ success: false, message: "Stream not found" });
        }

        // Only stream host/owner can promote/demote admins
        if (req.userId !== stream.userId) {
            return res.status(403).json({ success: false, message: "Only the host can toggle admin privileges." });
        }

        const { targetUserId } = req.body;
        if (!targetUserId) {
            return res.status(400).json({ success: false, message: "targetUserId is required." });
        }

        if (targetUserId === stream.userId) {
            return res.status(400).json({ success: false, message: "Host cannot be promoted or demoted." });
        }

        const isAdmin = await promoteDemoteAdminService({ streamId: stream.streamId, hostUserId: stream.userId, targetUserId });

        const hostUser = await prisma.user.findUnique({
            where: { id: req.userId },
            select: { username: true, firstName: true, lastName: true, privacyMysteryLive: true, vipSubscriptionActive: true }
        });
        const targetUser = await prisma.user.findUnique({
            where: { id: targetUserId },
            select: { username: true, firstName: true, lastName: true, privacyMysteryLive: true, vipSubscriptionActive: true }
        });

        const isHostStealth = Boolean(hostUser?.privacyMysteryLive && hostUser?.vipSubscriptionActive);
        const isTargetStealth = Boolean(targetUser?.privacyMysteryLive && targetUser?.vipSubscriptionActive);

        const hostDisplayName = hostUser ? (`${hostUser.firstName || ""} ${hostUser.lastName || ""}`.trim() || hostUser.username || "Host") : "Host";
        const targetDisplayName = targetUser ? (`${targetUser.firstName || ""} ${targetUser.lastName || ""}`.trim() || targetUser.username || "User") : "User";

        const hostName = isHostStealth ? (await getOrCreateSessionAlias(stream.streamId, req.userId) || "Host") : hostDisplayName;
        const targetName = isTargetStealth ? (await getOrCreateSessionAlias(stream.streamId, targetUserId) || "User") : targetDisplayName;

        const alertText = isAdmin
            ? `${targetName} is now a Room Admin.`
            : `${targetName} is no longer a Room Admin.`;

        const systemMessage = await sendMessageService({
            streamId: stream.streamId,
            senderId: SYSTEM_SENDER_ID,
            message: alertText,
            replyToUserId: isTargetStealth ? null : targetUserId,
            replyToUsername: targetName
        });

        broadcastToStream(stream.streamId, "admin_status_changed", {
            userId: isTargetStealth ? null : targetUserId,
            username: targetName,
            isAdmin,
            isMystery: isTargetStealth
        });

        broadcastToStream(stream.streamId, "new_message", systemMessage);

        return res.json({
            success: true,
            isAdmin
        });
    } catch (error) {
        return res.status(400).json({
            success: false,
            message: clientMessage(error)
        });
    }
};

const kickUser = async (req, res) => {
    try {
        const stream = await getLiveStreamService({ id: req.params.id });
        if (!stream) {
            return res.status(404).json({ success: false, message: "Stream not found" });
        }

        const isHost = req.userId === stream.userId;
        const isAdmin = await isStreamAdminService({ streamId: stream.streamId, userId: req.userId });

        // Must be host or admin
        if (!isHost && !isAdmin) {
            return res.status(403).json({ success: false, message: "Unauthorized: only the host or an admin can kick users." });
        }

        const { targetUserId } = req.body;
        if (!targetUserId) {
            return res.status(400).json({ success: false, message: "targetUserId is required." });
        }

        // Cannot kick the host
        if (targetUserId === stream.userId) {
            return res.status(400).json({ success: false, message: "Host cannot be kicked from their own stream." });
        }

        // Check if target user has active VIP subscription
        const targetVipCheck = await prisma.user.findUnique({
            where: { id: targetUserId },
            select: { vipSubscriptionActive: true }
        });
        if (targetVipCheck && targetVipCheck.vipSubscriptionActive) {
            return res.status(403).json({
                success: false,
                message: "VIP users cannot be kicked from live streams."
            });
        }

        // If kicker is admin (not host), check target properties
        if (!isHost) {
            const isTargetAdmin = await isStreamAdminService({ streamId: stream.streamId, userId: targetUserId });
            if (isTargetAdmin) {
                return res.status(403).json({ success: false, message: "Admins cannot kick other admins." });
            }

            // Wealth level validation
            const kickerLevel = await prisma.userLevel.findUnique({ where: { userId: req.userId } });
            const targetLevel = await prisma.userLevel.findUnique({ where: { userId: targetUserId } });

            const kickerWealth = kickerLevel ? (kickerLevel.wealthLevel || 1) : 1;
            const targetWealth = targetLevel ? (targetLevel.wealthLevel || 1) : 1;

            if (kickerWealth < targetWealth) {
                return res.status(403).json({
                    success: false,
                    message: `You cannot kick this user. Their wealth level (${targetWealth}) is higher than yours (${kickerWealth}).`
                });
            }
        }

        const { removedFromSheet } = await kickUserService({ streamId: stream.streamId, targetUserId });
        if (removedFromSheet) {
            broadcastToStream(stream.streamId, "user_left_sheet", { userId: targetUserId });
        }
        // Their LiveKit token can still publish: take them out of the media room too. They can't get
        // a new token for 10 min (join and rejoin-token refuse kicked users). Best effort.
        livekitRoomService.removeParticipant(stream.streamId, targetUserId).catch((err) => {
            if (!/not found|404/i.test(String(err?.message))) {
                console.warn(`[Kick] LiveKit removeParticipant failed for ${targetUserId} in ${stream.streamId}: ${err.message}`);
            }
        });
        if (stream.roomType === PARTY_ROOM_TYPE) {
            // Party: seat, request and invite go; everyone gets the new seat snapshot.
            await partyService.onKicked(stream.streamId, targetUserId).catch((err) =>
                console.warn(`[Kick] party seat cleanup failed for ${targetUserId} in ${stream.streamId}: ${err.message}`));
        }

        const kickerUser = await prisma.user.findUnique({
            where: { id: req.userId },
            select: { username: true, firstName: true, lastName: true, privacyMysteryLive: true, vipSubscriptionActive: true }
        });
        const targetUser = await prisma.user.findUnique({
            where: { id: targetUserId },
            select: { username: true, firstName: true, lastName: true, privacyMysteryLive: true, vipSubscriptionActive: true }
        });

        const isKickerStealth = Boolean(kickerUser?.privacyMysteryLive && kickerUser?.vipSubscriptionActive);
        const isTargetStealth = Boolean(targetUser?.privacyMysteryLive && targetUser?.vipSubscriptionActive);

        const kickerDisplayName = kickerUser ? (`${kickerUser.firstName || ""} ${kickerUser.lastName || ""}`.trim() || kickerUser.username || "Admin") : "Admin";
        const targetDisplayName = targetUser ? (`${targetUser.firstName || ""} ${targetUser.lastName || ""}`.trim() || targetUser.username || "User") : "User";

        const kickerName = isKickerStealth ? (await getOrCreateSessionAlias(stream.streamId, req.userId) || "Admin") : kickerDisplayName;
        const targetName = isTargetStealth ? (await getOrCreateSessionAlias(stream.streamId, targetUserId) || "User") : targetDisplayName;

        const alertText = `${targetName} removed from the room.`;

        const systemMessage = await sendMessageService({
            streamId: stream.streamId,
            senderId: SYSTEM_SENDER_ID,
            message: alertText,
            replyToUserId: isTargetStealth ? null : targetUserId,
            replyToUsername: targetName
        });

        // Broadcast to target specifically
        broadcastToStream(`user:${targetUserId}`, "kicked_from_room", {
            streamId: stream.streamId,
            message: "You have been removed from this stream by an admin."
        });

        // Force socket disconnection from the room
        await forceLeaveRoom(targetUserId, stream.streamId);

        // Broadcast user kicked
        broadcastToStream(stream.streamId, "user_kicked", {
            userId: isTargetStealth ? null : targetUserId,
            username: targetName,
            kickedBy: kickerName,
            isMystery: isTargetStealth
        });

        broadcastToStream(stream.streamId, "new_message", systemMessage);

        return res.json({
            success: true,
            message: `${targetName} has been kicked.`
        });
    } catch (error) {
        return res.status(400).json({
            success: false,
            message: clientMessage(error)
        });
    }
};

const setRoomPassword = async (req, res) => {
    try {
        const stream = await getLiveStreamService({ id: req.params.id });
        if (!stream) {
            return res.status(404).json({ success: false, message: "Stream not found" });
        }

        // Only stream host/owner can set stream password
        if (req.userId !== stream.userId) {
            return res.status(403).json({ success: false, message: "Only the host can set stream password." });
        }

        const { password } = req.body;

        await setStreamPasswordService({ streamId: stream.streamId, password });

        return res.json({
            success: true,
            message: password ? "Stream password updated successfully." : "Stream password disabled."
        });
    } catch (error) {
        return res.status(400).json({
            success: false,
            message: clientMessage(error)
        });
    }
};


const setChatPermission = async (req, res) => {
    try {
        const stream = await getLiveStreamService({ id: req.params.id });
        if (!stream) {
            return res.status(404).json({ success: false, message: "Stream not found" });
        }

        // Only stream host/owner can set chat permission settings
        if (req.userId !== stream.userId) {
            return res.status(403).json({ success: false, message: "Only the host can set chat permission settings." });
        }

        const { mode } = req.body;
        const validModes = ["EVERYONE", "ALL_MUTED", "FOLLOWERS_ONLY", "ADMINS_ONLY"];
        if (!mode || !validModes.includes(mode)) {
            return res.status(400).json({
                success: false,
                message: `Invalid mode. Allowed modes: ${validModes.join(", ")}`
            });
        }

        const updatedMode = await setChatPermissionService({
            streamId: stream.streamId,
            mode
        });

        broadcastToStream(stream.streamId, "chat_permission_changed", {
            streamId: stream.streamId,
            chatPermissionMode: updatedMode
        });

        return res.json({
            success: true,
            chatPermissionMode: updatedMode,
            message: `Chat permission mode updated to ${updatedMode}.`
        });
    } catch (error) {
        return res.status(400).json({
            success: false,
            message: clientMessage(error)
        });
    }
};

const getGifts = async (req, res) => {
    try {
        const page = parseInt(req.query.page, 10) || 1;
        const limit = GIFT_CATALOG_PAGE_SIZE;
        // LIVE-37: cached catalogue (busted by ol-node-rest's gift edits).
        const { data, total } = await getActiveGiftCatalogPage(page);

        return res.status(200).json({
            success: true,
            data,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit)
            }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: clientMessage(error) });
    }
};


const sendStreamGift = async (req, res) => {
    // Party: several seats at once (additive; `targetUserId` alone behaves as before).
    if (Array.isArray(req.body?.targetUserIds)) return sendStreamGiftMulti(req, res);
    try {
        const { giftId, targetUserId, count = 1, clientTxId = null } = req.body;
        const streamDbId = req.params.id;

        if (!giftId) {
            return res.status(400).json({ success: false, message: "giftId is required." });
        }

        const giftCount = count
        const result = await sendStreamGiftService({ streamDbId, senderId: req.userId, giftId, targetUserId, count: giftCount, clientTxId });
        await emitStreamGiftEffects({ req, streamDbId, result });
        return res.status(200).json(giftSuccessBody(result));
    } catch (error) {
        // The debit is synchronous now, so these are the client's real outcome.
        const e = classifyGiftError(error);
        return res.status(e.status).json({ success: false, ...(e.code ? { code: e.code } : {}), message: e.message });
    }
};

/**
 * POST /:id/send-gift with `targetUserIds[]` (party rooms): the same gift to 1..11 seated users,
 * one ledger operation each (see party/partyGifts.js). 200 when at least one was sent, with
 * per-receiver `results`; otherwise the first failure's status/code.
 */
const sendStreamGiftMulti = async (req, res) => {
    try {
        const { giftId, targetUserIds, count = 1, clientTxId = null } = req.body;
        const streamDbId = req.params.id;
        if (!giftId) {
            return res.status(400).json({ success: false, message: "giftId is required." });
        }
        const stream = await getLiveStreamService({ id: streamDbId });
        if (!stream || stream.endedAt !== null) {
            return res.status(404).json({ success: false, code: "ROOM_GONE", message: "Live stream not found or ended." });
        }
        if (stream.roomType !== PARTY_ROOM_TYPE) {
            return res.status(400).json({ success: false, code: "NOT_PARTY", message: "Sending to several receivers is for party rooms." });
        }
        const check = validateGiftTargets(targetUserIds, {
            senderId: req.userId,
            seated: await partyService.seatedUsers(stream.streamId),
        });
        if (!check.ok) {
            return res.status(400).json({ success: false, code: check.code, message: "Invalid gift receivers.", ...(check.targets ? { targets: check.targets } : {}) });
        }
        if (check.targets.length > 1) {
            const gift = await getGiftInfoService({ giftId });
            if (gift && isLuckyGift(gift)) {
                return res.status(400).json({ success: false, code: "LUCKY_SINGLE_TARGET", message: "Lucky gifts go to one receiver at a time." });
            }
        }

        const { results } = await sendGiftToTargets({
            targets: check.targets,
            clientTxId,
            sendOne: (target, txId) => sendStreamGiftService({ streamDbId, senderId: req.userId, giftId, targetUserId: target, count, clientTxId: txId }),
            afterOne: (result) => emitStreamGiftEffects({ req, streamDbId, result }),
        });
        const sent = results.filter((r) => r.success);
        const body = results.map((r) => ({
            targetUserId: r.targetUserId,
            success: r.success,
            ...(r.success ? { transactionId: r.result.transactionId || null, sendValue: giftSuccessBody(r.result).data.sendValue } : { code: r.code, message: r.message }),
        }));
        if (!sent.length) {
            const first = results[0];
            return res.status(first.status || 400).json({ success: false, ...(first.code ? { code: first.code } : {}), message: first.message, results: body });
        }
        const last = giftSuccessBody(sent[sent.length - 1].result);
        return res.status(200).json({
            ...last,
            message: sent.length === results.length ? "Gift sent successfully" : `Gift sent to ${sent.length} of ${results.length}`,
            data: { ...last.data, sendValue: sent.reduce((a, r) => a + giftSuccessBody(r.result).data.sendValue, 0) },
            results: body,
        });
    } catch (error) {
        const e = classifyGiftError(error);
        return res.status(e.status).json({ success: false, ...(e.code ? { code: e.code } : {}), message: e.message });
    }
};

const giftSuccessBody = (result) => ({
    success: true,
    message: "Gift sent successfully",
    data: {
        newBalance: result.newBalance !== undefined ? result.newBalance : (result.senderRemainingCoins !== undefined ? Number(result.senderRemainingCoins) : null),
        currentLevel: result.currentLevel,
        isLevelUp: result.isLevelUp,
        isLucky: result.isLucky || false,
        sendValue: result.totalCost !== undefined ? Number(result.totalCost) : (Number(result.socketPayload?.gift?.coinCost || 0) * Number(result.socketPayload?.count || 1)),
        returnValue: result.totalRewardCoins !== undefined ? Number(result.totalRewardCoins) : (result.luckyWin ? Number(result.luckyWin.rewardCoins) : 0),
        transactionId: result.transactionId || null,
        category: result.category || null
    }
});

/** Everything a committed stream gift triggers: room/user events, wallet, gallery, global banners. */
const emitStreamGiftEffects = async ({ req, streamDbId, result }) => {
        const emitGiftSentBundle = () => {
            // Broadcast GIFT_SENT to stream UUID, stream DB ID, receiver personal channel, and sender personal channel
            broadcastToStream(result.socketPayload.streamId, "GIFT_SENT", result.socketPayload);
            if (streamDbId && streamDbId !== result.socketPayload.streamId) {
                broadcastToStream(streamDbId, "GIFT_SENT", result.socketPayload);
            }
            if (result.socketPayload.receiverId) {
                broadcastToStream(`user:${result.socketPayload.receiverId}`, "GIFT_SENT", result.socketPayload);
            }
            if (req.userId) {
                broadcastToStream(`user:${req.userId}`, "GIFT_SENT", result.socketPayload);
            }
            if (result.luckyWin) {
                broadcastToStream(result.socketPayload.streamId, "LUCKY_GIFT_WIN", result.luckyWin);
            }
        };

        // F6: lucky sends emit GIFT_SENT / LUCKY_GIFT_WIN at most once per transactionId.
        if (result.isLucky) {
            await withLuckyEmitOnce(result.transactionId, emitGiftSentBundle);
        } else {
            emitGiftSentBundle();
        }

        if (result.socketPayload.receiverId) {
            broadcastToStream(`user:${result.socketPayload.receiverId}`, "wallet_updated", {
                currency: "POINT",
                pointsAwarded: result.socketPayload.pointsAwarded,
                newTotalPoints: result.socketPayload.receiverTotalPoints
            });
        }



        // Broadcast gallery update if it unlocked a new gallery target progress
        const progressData = result.galleryProgress || result.galleryProgressUpdate || (result.socketPayload && result.socketPayload.galleryProgress);
        if (progressData) {
            broadcastToStream(result.socketPayload.streamId, "GIFT_GALLERY_UPDATE", progressData);
            broadcastToStream(result.socketPayload.streamId, "GIFT_GALLERY_PROGRESS_UPDATED", progressData);

            // 100% Gallery Completion Global Announcement ({host} completed the Gift Collection)
            if (progressData.isCompleted || progressData.currentProgress >= progressData.totalTarget) {
                setImmediate(async () => {
                    try {
                        const streamObj = await getLiveStreamService({ id: streamDbId });
                        let hostName = "Host";
                        let hostAvatarUrl = null;
                        if (streamObj) {
                            const hostUser = await getHostProfileService({ hostUserId: streamObj.userId });
                            hostName = hostUser?.username || "Host";
                            hostAvatarUrl = hostUser?.avatarUrl || null;
                        }

                        broadcastGlobalMessage("GLOBAL_ANNOUNCEMENT", {
                            type: "GALLERY_COMPLETED",
                            data: {
                                hostName,
                                hostAvatarUrl,
                                message: `${hostName} completed the Gift Collection.`,
                                streamId: result.socketPayload.streamId,
                                // Additive: the app opens the party screen for PARTY.
                                roomType: streamObj?.roomType || VIDEO_ROOM_TYPE,
                                title: streamObj?.title || null
                            }
                        });
                        console.log(`[Global Announcement] Gallery Completed by host ${hostName}`);
                    } catch (annError) {
                        console.error("[Gallery Completion Announcement Error]:", annError.message);
                    }
                });
            }
        }

        // Global announcements (Non-blocking background worker - Total Gift Cost >= 300,000 Coins)
        const totalGiftCost = Number(result.socketPayload.totalCost || (Number(result.socketPayload.gift?.coinCost || 0) * Number(result.socketPayload.count || 1)));
        console.log(`[SendStreamGift Controller] Debug Gift Cost Check -> giftCost: ${result.socketPayload.gift?.coinCost}, count: ${result.socketPayload.count}, totalCost: ${result.socketPayload.totalCost}, calculatedTotal: ${totalGiftCost}`);
        if (totalGiftCost >= 300000 || Number(result.socketPayload.gift?.coinCost || 0) >= 300000) {
            setImmediate(async () => {
                try {
                    const streamObj = await getLiveStreamService({ id: streamDbId });
                    let hostName = "Host";
                    if (streamObj) {
                        const hostUser = await getHostProfileService({ hostUserId: streamObj.userId });
                        hostName = hostUser?.username || "Host";
                    }

                    const announcementData = {
                        type: "HIGH_VALUE_GIFT",
                        data: {
                            senderName: result.socketPayload.senderName,
                            senderAvatarUrl: result.socketPayload.senderAvatarUrl || null,
                            giftName: result.socketPayload.gift.name,
                            giftDisplayImageUrl: result.socketPayload.gift.displayImageUrl || null,
                            coinCost: totalGiftCost,
                            hostName: hostName,
                            streamId: result.socketPayload.streamId,
                            // Additive: party rooms name the seated receiver (not always the host).
                            roomType: streamObj?.roomType || VIDEO_ROOM_TYPE,
                            title: streamObj?.title || null,
                            receiverName: result.socketPayload.receiverName || hostName
                        }
                    };

                    console.log(`[Global Announcement] 🚀 Triggering High Value Gift Announcement! Total Cost: ${totalGiftCost} Coins | Gift: ${result.socketPayload.gift.name}`);
                    await broadcastGlobalMessage("GLOBAL_ANNOUNCEMENT", announcementData);
                    await broadcastGlobalMessage("GLOBAL_GIFT_ANNOUNCEMENT", announcementData);
                    await broadcastGlobalMessage("global_announcement", announcementData);
                } catch (annError) {
                    console.error("[Global Announcement Error]:", annError.message);
                }
            });
        }
};

const sendGlobalMessage = async (req, res) => {
    try {
        const { message, streamId } = req.body;
        if (!message) {
            return res.status(400).json({ success: false, message: "message is required." });
        }

        let resolvedStreamId = streamId || null;
        let roomType = null;
        if (streamId) {
            const stream = await getLiveStreamService({ id: streamId });
            if (stream) {
                resolvedStreamId = stream.streamId;
                roomType = stream.roomType || VIDEO_ROOM_TYPE;
            }
        }

        const result = await sendGlobalMessageService({ senderId: req.userId, message, streamId: resolvedStreamId });

        // 1. Broadcast global announcement banner to all connected sockets
        // (additive `roomType`: the app opens the party screen for PARTY; null = not sent from a room).
        broadcastGlobalMessage("GLOBAL_MESSAGE_SENT", { ...result.socketPayload, roomType });

        // 2. If sent from inside a live stream room, ALSO create and broadcast as a chat message in that room's chat box
        if (resolvedStreamId) {
            setImmediate(async () => {
                try {
                    const chatMsg = await sendMessageService({
                        streamId: resolvedStreamId,
                        senderId: req.userId,
                        message
                    });
                    broadcastToStream(resolvedStreamId, "new_message", chatMsg);
                } catch (chatErr) {
                    console.error("[Global Message Room Chat Error]:", chatErr.message);
                }
            });
        }

        return res.status(200).json({
            success: true,
            message: "Global message sent successfully",
            data: {
                newBalance: result.newBalance
            }
        });
    } catch (error) {
        return res.status(400).json({ success: false, message: clientMessage(error) });
    }
};

const getWalletBalance = async (req, res) => {
    try {
        // Display only - this value is never used to authorise a debit.
        const cachedCoins = await readCoinBalanceCacheForDisplay(req.userId);
        if (cachedCoins !== null) {
            return res.status(200).json({
                success: true,
                balance: Number(cachedCoins)
            });
        }

        const wallet = await getOrCreateWallet(req.userId, WalletCurrencyType.COIN);
        const coins = await getFastCoinBalance(wallet.id);
        await writeCoinBalanceCache(req.userId, coins);

        return res.status(200).json({
            success: true,
            balance: Number(coins)
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: clientMessage(error) });
    }
};

const followUser = async (req, res) => {
    try {
        const { targetUserId } = req.params;
        const { streamId } = req.body;
        const followerId = req.userId;

        const result = await followUserService({ followerId, followingId: targetUserId });

        if (streamId) {
            setImmediate(async () => {
                try {
                    const [followerUser, streamObj] = await Promise.all([
                        prisma.user.findUnique({
                            where: { id: followerId },
                            select: { privacyMysteryLive: true, vipSubscriptionActive: true }
                        }),
                        getLiveStreamService({ id: streamId })
                    ]);

                    const isFollowerStealth = Boolean(followerUser?.privacyMysteryLive && followerUser?.vipSubscriptionActive);
                    const displayFollowerName = isFollowerStealth ? (await getOrCreateSessionAlias(streamId, followerId) || "Mystery User") : result.followerName;

                    const isHostFollowed = Boolean(streamObj && streamObj.userId === targetUserId);
                    const followMessageText = isHostFollowed
                        ? `${displayFollowerName} followed the host.`
                        : `${displayFollowerName} followed ${result.followingName}.`;

                    const systemMessage = await sendMessageService({
                        streamId,
                        senderId: SYSTEM_SENDER_ID,
                        message: followMessageText,
                        replyToUserId: isFollowerStealth ? null : followerId,
                        replyToUsername: displayFollowerName
                    });

                    broadcastToStream(streamId, "USER_FOLLOWED", {
                        followerId: isFollowerStealth ? null : result.followerId,
                        followerName: displayFollowerName,
                        followingId: result.followingId,
                        followingName: result.followingName,
                        isMystery: isFollowerStealth
                    });

                    broadcastToStream(streamId, "new_message", systemMessage);
                } catch (bgErr) {
                    console.error("[Follow Async Background Error]:", bgErr.message);
                }
            });
        }

        return res.status(200).json({
            success: true,
            message: "Followed successfully",
            data: result
        });
    } catch (error) {
        return res.status(400).json({ success: false, message: clientMessage(error) });
    }
};

const unfollowUser = async (req, res) => {
    try {
        const { targetUserId } = req.params;
        const { streamId } = req.body;
        const followerId = req.userId;

        await unfollowUserService({ followerId, followingId: targetUserId });

        if (streamId) {
            broadcastToStream(streamId, "USER_UNFOLLOWED", {
                followerId,
                followingId: targetUserId
            });
        }

        return res.status(200).json({
            success: true,
            message: "Unfollowed successfully"
        });
    } catch (error) {
        return res.status(400).json({ success: false, message: clientMessage(error) });
    }
};

const checkFollowStatus = async (req, res) => {
    try {
        const { targetUserId } = req.params;
        const followerId = req.userId;

        const result = await checkFollowStatusService({ followerId, followingId: targetUserId });

        return res.status(200).json({
            success: true,
            isFollowing: result.isFollowing
        });
    } catch (error) {
        return res.status(400).json({ success: false, message: clientMessage(error) });
    }
};

const verifyStreamFrame = async (req, res) => {
    try {
        const { id } = req.params;
        const { base64Image } = req.body;

        if (!base64Image) {
            return res.status(400).json({ success: false, message: "Missing base64Image." });
        }

        // Party rooms are audio-only: there is no video frame to moderate.
        const stream = await getLiveStreamService({ id }).catch(() => null);
        if (stream?.roomType === PARTY_ROOM_TYPE) {
            return res.status(200).json({ success: true, data: { skipped: true, reason: 'AUDIO_ROOM' } });
        }

        const result = await verifyStreamFrameService({ id, base64Image });

        return res.status(200).json({
            success: true,
            data: result
        });
    } catch (error) {
        console.error("[Stream Moderation Controller] Error:", error);
        return res.status(400).json({ success: false, message: clientMessage(error) });
    }
};

const getMyLivePhoto = async (req, res) => {
    try {
        const livePhoto = await prisma.userLivePhoto.findUnique({
            where: { userId: req.userId },
            select: { imageUrl: true }
        });
        return res.json({
            success: true,
            imageUrl: livePhoto?.imageUrl || null
        });
    } catch (error) {
        return res.status(400).json({ success: false, message: clientMessage(error) });
    }
};

const getGiftGalleryTargets = async (req, res) => {
    try {
        const hostId = req.query.hostId || req.userId;
        const data = await getGiftGalleryTargetsService(hostId);
        return res.json({ success: true, data });
    } catch (error) {
        return res.status(400).json({ success: false, message: clientMessage(error) });
    }
};

const reportFakeLive = async (req, res) => {
    try {
        const streamDbId = req.params.id;
        const { base64Image, additionalInfo } = req.body;

        const result = await reportFakeLiveService({
            streamDbId,
            reporterId: req.userId,
            base64Image,
            additionalInfo
        });

        return res.status(200).json(result);
    } catch (error) {
        console.error("[Report Fake Live Controller] Error:", error);
        return res.status(400).json({ success: false, message: clientMessage(error) });
    }
};

const getUserEffectSettings = async (req, res) => {
    try {
        const data = await getUserEffectSettingsService(req.userId);
        return res.status(200).json({ success: true, data });
    } catch (error) {
        return res.status(400).json({ success: false, message: clientMessage(error) });
    }
};

const updateUserEffectSettings = async (req, res) => {
    try {
        const data = await updateUserEffectSettingsService(req.userId, req.body);
        return res.status(200).json({
            success: true,
            message: "Effect settings updated successfully",
            data
        });
    } catch (error) {
        return res.status(400).json({ success: false, message: clientMessage(error) });
    }
};

const getFansRanking = async (req, res) => {
    try {
        const { hostId } = req.params;
        const { period } = req.query;

        if (!hostId) {
            return res.status(400).json({ success: false, message: "hostId is required." });
        }

        const data = await getFansRankingService({
            hostId,
            period,
            currentUserId: req.userId
        });

        return res.status(200).json({
            success: true,
            ...data
        });
    } catch (error) {
        return res.status(400).json({ success: false, message: clientMessage(error) });
    }
};

const sendLuckyGift = async (req, res) => {
    try {
        const { receiverId, streamId, giftId, comboCount = 1, clientTxId } = req.body;
        const senderId = req.userId;

        if (!receiverId || !streamId || !giftId) {
            return res.status(400).json({
                success: false,
                message: "receiverId, streamId, and giftId are required."
            });
        }

        const result = await sendLuckyGiftService({
            senderId,
            receiverId,
            streamId,
            giftId,
            comboCount: comboCount || 1,
            clientTxId: clientTxId || null
        });

        // Trigger Global Announcement if Lucky Gift Total Cost >= 300,000 Coins
        if (result && result.totalCost >= 300000) {
            setImmediate(async () => {
                try {
                    const streamObj = await getLiveStreamService({ id: streamId });
                    let hostName = "Host";
                    if (streamObj) {
                        const hostUser = await getHostProfileService({ hostUserId: streamObj.userId });
                        hostName = hostUser?.username || "Host";
                    }

                    const senderUser = await getHostProfileService({ hostUserId: senderId });

                    broadcastGlobalMessage("GLOBAL_ANNOUNCEMENT", {
                        type: "HIGH_VALUE_GIFT",
                        data: {
                            senderName: senderUser?.username || "Gifter",
                            senderAvatarUrl: senderUser?.avatarUrl || null,
                            giftName: result.gift?.name || "Lucky Gift",
                            giftDisplayImageUrl: result.gift?.displayImageUrl || null,
                            coinCost: result.totalCost,
                            hostName: hostName,
                            streamId: streamId
                        }
                    });
                } catch (annErr) {
                    console.error("[LuckyGift Global Announcement Error]:", annErr.message);
                }
            });
        }

        return res.status(200).json(result);
    } catch (error) {
        console.error("[LuckyGift Controller] Error:", error.message);
        return res.status(400).json({
            success: false,
            message: clientMessage(error)
        });
    }
};

const getHostStats = async (req, res) => {
    try {
        const hostUserId = req.query.hostId || req.userId;
        if (!hostUserId) {
            return res.status(400).json({
                success: false,
                message: "hostId parameter or authentication token required."
            });
        }

        const period = req.query.period || 'today';
        const data = await getHostStatsService({ hostUserId, period });
        return res.json({
            success: true,
            data
        });
    } catch (error) {
        return res.status(400).json({
            success: false,
            message: clientMessage(error)
        });
    }
};

const streamHeartbeat = async (req, res) => {
    try {
        const streamId = req.body.streamId || req.query.streamId;
        if (!streamId) {
            return res.status(400).json({
                success: false,
                message: "streamId is required."
            });
        }
        const timestamp = await recordStreamHeartbeat(streamId, req.userId);
        return res.json({
            success: true,
            timestamp,
            message: "Stream heartbeat recorded."
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            message: clientMessage(error)
        });
    }
};

router.get('/host-stats', auth, getHostStats);
router.get('/user/effect-settings', auth, getUserEffectSettings);
router.patch('/user/effect-settings', auth, updateUserEffectSettings);
router.post('/follow/:targetUserId', auth, followUser);
router.post('/unfollow/:targetUserId', auth, unfollowUser);
router.get('/follow-check/:targetUserId', auth, checkFollowStatus);

router.get('/fans-ranking/:hostId', auth, getFansRanking);
router.get('/my-photo', auth, getMyLivePhoto);
router.get('/gift-gallery/targets', auth, getGiftGalleryTargets);

/**
 * POST /live-stream/connect-failure — the app reports that LiveKit Room.connect (or a
 * reconnect) failed, so a failed go-live/join has a reason attached (LIVE-06b).
 * Always 202 for a well-formed report; rate-limited per user. Never affects the stream.
 */
const reportConnectFailure = async (req, res) => {
    const b = req.body || {};
    const role = b.role === 'host' || b.role === 'viewer' ? b.role : null;
    if (!role) {
        return res.status(400).json({ success: false, message: "role must be 'host' or 'viewer'." });
    }
    if (!(await allowClientFailureReport(req.userId))) {
        return res.status(429).json({ success: false, message: 'Too many failure reports; try again later.' });
    }
    recordLiveFailure({
        kind: LIVE_FAILURE_KINDS.CLIENT_CONNECT_FAILED,
        source: 'app',
        role,
        userId: req.userId,
        streamId: typeof b.streamId === 'string' ? b.streamId : null,
        code: typeof b.errorType === 'string' ? b.errorType : 'CONNECT_FAILED',
        message: typeof b.errorMessage === 'string' ? b.errorMessage : null,
        meta: {
            role,
            phase: b.phase,
            attempt: Number.isFinite(Number(b.attempt)) ? Number(b.attempt) : undefined,
            durationMs: Number.isFinite(Number(b.durationMs)) ? Number(b.durationMs) : undefined,
            network: b.network,
            platform: b.platform,
            osVersion: b.osVersion,
            deviceModel: b.deviceModel,
            appVersion: b.appVersion || req.headers['x-app-version'],
            sdkVersion: b.sdkVersion,
            livekitUrl: b.livekitUrl
        }
    });
    return res.status(202).json({ success: true });
};

/**
 * POST /live-stream/client-events (BE-02): a batch of up to 50 app-reported events (crashes, unclean
 * exits, connect failures, network notices), sent from the app's offline queue, so events may be up
 * to 7 days old (`occurredAt` = app clock). Per-event results; one bad event never fails the batch.
 * Rate limit: 60 events per user per minute. Dedupe on the event `id` (UUID) for 8 days.
 */
const reportClientEvents = async (req, res) => {
    const events = Array.isArray(req.body?.events) ? req.body.events : null;
    if (!events || events.length === 0) {
        return res.status(400).json({ success: false, message: 'events must be a non-empty array.' });
    }
    if (events.length > CLIENT_EVENTS_MAX_BATCH) {
        return res.status(400).json({ success: false, message: `At most ${CLIENT_EVENTS_MAX_BATCH} events per request.` });
    }
    if (!(await allowClientFailureReport(req.userId, events.length, CLIENT_EVENTS_RATE_PER_MIN, 'events'))) {
        return res.status(429).json({ success: false, message: 'Too many events; try again later.' });
    }
    let accepted = 0;
    let duplicates = 0;
    const rejected = [];
    const lifecycle = [];
    for (let i = 0; i < events.length; i += 1) {
        const r = await recordClientEvent(req.userId, events[i], req.headers['x-app-version']);
        if (r === 'ok') {
            accepted += 1;
            lifecycle.push(events[i]);
        } else if (r === 'duplicate') duplicates += 1;
        else rejected.push({ index: i, reason: r });
    }
    // LIVE-70: host left / came back to the app (hostBackgroundEnd.js). Off the response path.
    if (lifecycle.length) applyClientLifecycleEvents(req.userId, lifecycle).catch(() => { });
    return res.status(202).json({ success: true, accepted, duplicates, rejected });
};

/**
 * BE-14: GET /:id/rejoin-token. A fresh LiveKit token for the same room after a drop, without
 * repeating go-live / join. 404 once the stream has ended, so the app falls back to the end screen.
 */
const getRejoinToken = async (req, res) => {
    try {
        const result = await rejoinTokenService({ id: req.params.id, userId: req.userId }, {
            getStream: (id) => getLiveStreamService({ id }),
            isKicked: (streamId, userId) => isUserKickedService({ streamId, userId }),
            hasJoined: async (streamId, userId) =>
                redisClient.isOpen ? !!(await redisClient.sIsMember(`stream:history:${streamId}`, userId)) : false,
            // Party rooms: the token carries the current seat role (speaker / listener).
            hostToken: async (room, userId) =>
                (await partyService.isParty(room)) ? partyService.token(room, userId) : generateStreamHostToken(room, userId),
            viewerToken: async (room, userId) =>
                (await partyService.isParty(room)) ? partyService.token(room, userId) : generateStreamViewerToken(room, userId),
        });
        if (!result.ok) {
            return res.status(result.status).json({ success: false, code: result.code, message: result.message });
        }
        return res.json({ success: true, token: result.token, role: result.role, streamId: result.streamId, id: result.id });
    } catch (error) {
        return res.status(400).json({ success: false, message: clientMessage(error) });
    }
};

/**
 * LIVE-71 (B-3): GET /net-rules. The window rule for network warnings (netRules.js); also in the
 * join response. Hosts read it here (they never call /join).
 */
const getNetRulesHandler = async (req, res) => {
    try {
        return res.json({ success: true, netRules: await getNetRules() });
    } catch (error) {
        return res.status(400).json({ success: false, message: clientMessage(error) });
    }
};

/**
 * LIVE-71 (B-6): POST /prefetch-tokens { ids: [up to 3 stream ids] }. Short-lived (10 min) viewer
 * tokens for the lives next to the one on screen, so the app can connect to LiveKit while the
 * user swipes. The app still calls /join for the live it opens. Lives the user can't join right
 * now (ended, party, kicked, password) come back with token null and a reason.
 */
const prefetchTokens = async (req, res) => {
    try {
        const ids = req.body?.ids;
        if (!Array.isArray(ids) || ids.length === 0 || ids.length > PREFETCH_MAX_IDS || !ids.every((i) => typeof i === 'string' && i.length > 0 && i.length <= 100)) {
            return res.status(400).json({ success: false, message: `ids must be 1 to ${PREFETCH_MAX_IDS} stream ids.` });
        }
        const tokens = await prefetchTokensService(req.userId, ids, {
            getStream: (id) => getLiveStreamService({ id }),
            isKicked: (streamId, userId) => isUserKickedService({ streamId, userId }),
            hasPassword: async (streamId) => Boolean(await getStreamPasswordService({ streamId })),
            viewerToken: (room, userId) => generateStreamViewerToken(room, userId, { ttl: '10m' }),
        });
        return res.json({ success: true, tokens });
    } catch (error) {
        return res.status(400).json({ success: false, message: clientMessage(error) });
    }
};

router.get('/net-rules', auth, getNetRulesHandler);
router.post('/prefetch-tokens', auth, prefetchTokens);
router.post('/heartbeat', auth, streamHeartbeat);
router.post('/connect-failure', auth, reportConnectFailure);
router.post('/client-events', auth, reportClientEvents);
router.post('/go-live', auth, fastGoLiveStream);
router.post('/end/:id', auth, endLiveStream);
router.post('/join/:id', auth, joinLiveStream);
router.post('/leave/:id', auth, leaveLiveStream);
router.get('/list', auth, getLiveStreams);
router.get('/gifts', auth, getGifts);
router.get('/wallet/balance', auth, getWalletBalance);
router.get('/:id/rejoin-token', auth, getRejoinToken);
router.get('/:id/audience', auth, getAudience);
router.get('/:id', auth, getLiveStream);
router.post('/:id/message', auth, sendMessage);
router.get('/:id/messages', auth, getMessages);
router.post('/:id/toggle-admin', auth, toggleAdminStatus);
router.post('/:id/kick', auth, kickUser);
router.post('/:id/password', auth, setRoomPassword);
router.post('/:id/chat-permission', auth, setChatPermission);
router.post('/:id/send-gift', auth, sendStreamGift);
router.post('/lucky-gift/send', auth, sendLuckyGift);
router.post('/global-message', auth, sendGlobalMessage);
router.post('/:id/verify-frame', auth, verifyStreamFrame);
router.post('/:id/report-fake', auth, reportFakeLive);

export default router;