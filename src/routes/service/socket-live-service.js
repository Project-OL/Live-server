import { leaveStreamService, getViewerCountService, sendMessageService, SYSTEM_SENDER_ID, getOrCreateSessionAlias, removeSessionAlias } from './serviceMessage.js';
import prisma from '../../config/prisma.js';
import { LevelType } from '@prisma/client';
import {
    addUserToSheetService,
    removeUserFromSheetService,
    toggleUserSheetMuteService,
    getSheetUsersService,
    isStreamAdminService,
    getStreamAdminsService,
    getMicPermissionService,
    setMicPermissionService,
    setChatPermissionService,
    sendStreamGiftService,
    handleCameraStateChangeService,
    endLiveStreamService,
    // LIVE-55: `clear_chat` used this without importing it, so its "cleared all room messages"
    // system message threw a ReferenceError and was never sent.
    getLiveStreamService
} from './serviceLive.js';
import { rejectNotOwner } from '../../utils/ownershipCheck.js';
import { socketUserId } from '../../socket/socketAuth.js';
import { sendLuckyGiftService } from './serviceLuckyGift.js';
import { withLuckyEmitOnce } from '../../modules/luckyGift/emitDedupe.js';
import { roomPublicId } from './roomPublicId.js';
import { recordSheetInvite, clearSheetInvite, resolveSheetInviteAccept } from './sheetInvite.js';
import { attachPartySocket } from '../../party/partySocket.js';
import { startPartyReconciler } from '../../party/partyReconciler.js';
import { partyAudience } from '../../party/partyAudience.js';
import { partyService, partyEnabled, GRACE_TIMER as PARTY_GRACE_TIMER, MUTE_TIMER as PARTY_MUTE_TIMER, ADMIN_TIMER as PARTY_ADMIN_TIMER } from '../../party/partyService.js';
import { client as redisClient } from '../../config/redis.js';
import { clientInfoFromSocket, isPartyCapable, partyGateOn, bannerRoomType } from '../../party/partyClient.js';
import { isUserRestrictedFast } from './serviceAdmin.js';
import { clearHostReturnTimeout } from '../../modules/videoCall/service.js';
import { recordStreamHeartbeat, startStreamHeartbeatMonitor, HOST_DISCONNECT_TIMEOUT_MS } from './serviceHeartbeat.js';
import { startTrafficSnapshot } from '../../services/traffic.service.js';
import { startActiveStreamReconciler } from '../../services/liveHostStatus.service.js';
import { handleClientQuality } from '../../services/networkNotice.service.js';
import {
    isShuttingDown,
    registerDurableHandler,
    scheduleDurable,
    cancelDurable
} from '../../services/cluster.service.js';
import { clientMessage } from '../../utils/clientError.js';
import { leaveIsForCurrentStream } from './streamSocketState.js';
import { markHostAway, clearHostAway, isHostAway, liveStreamWhere } from './hostAway.js';
import { markHostBackground, clearHostBackground } from './hostBackgroundEnd.js';
import { handleHostSwitching, handleHostNet, liveStateForJoin, publishLiveState, endedPayload, liveStateMode, LIVE_STATE_EVENT } from './liveState.js';


let ioInstance = null;

/**
 * Durable timers (LIVE-09 L4, cluster.service.js): deadlines live in Redis so a
 * restart or another node still fires them. Keys are "<streamId>:<userId>".
 *   host_disconnect  end the stream if the host's socket stays gone (HOST_DISCONNECT_TIMEOUT_MS)
 *   sheet_unmute     lift a host-applied seat mute after 30 minutes
 */
const HOST_DISCONNECT_TIMER = "host_disconnect";
const SHEET_UNMUTE_TIMER = "sheet_unmute";
const SHEET_UNMUTE_MS = 30 * 60 * 1000;

const splitStreamUserKey = (key) => {
    const i = key.lastIndexOf(":");
    return { streamId: key.slice(0, i), userId: key.slice(i + 1) };
};

registerDurableHandler(HOST_DISCONNECT_TIMER, async (key, payload) => {
    const { streamId, userId } = splitStreamUserKey(key);
    const dbStreamId = payload?.dbStreamId || null;
    const timerKey = `host:disconnect_timer:${streamId}`;

    let isStillPending = true;
    if (redisClient.isOpen) {
        const val = await redisClient.get(timerKey);
        isStillPending = (val === "pending");
    }

    if (!isStillPending) {
        console.log(`[Socket Host Disconnect Cancelled] Host reconnected within grace period for stream ${streamId}.`);
        return;
    }

    console.log(`[Socket Host Disconnect Timeout] Host ${userId} did NOT reconnect to stream ${streamId} within ${HOST_DISCONNECT_TIMEOUT_MS}ms grace period. Auto-ending live stream...`);
    if (redisClient.isOpen) {
        await redisClient.del(timerKey).catch(() => { });
    }

    // Verify stream is still live before auto-ending
    const activeStream = await prisma.liveStream.findFirst({
        where: {
            OR: [{ streamId }, { id: dbStreamId || streamId }],
            isLive: true
        }
    });
    if (!activeStream) return;

    // Check 1: Is host in an active Video Call?
    const activeCall = await prisma.videoCallSession.findFirst({
        where: {
            OR: [{ creatorId: userId }, { callerId: userId }],
            status: "ACTIVE"
        }
    });

    // Check 2: Is host in 2-minute Video Call Return Grace Period?
    let isReturnGraceActive = false;
    if (redisClient.isOpen) {
        const val1 = await redisClient.get(`host:return_timer:${streamId}:${userId}`);
        const val2 = await redisClient.get(`host:return_timer:${userId}`);
        isReturnGraceActive = (val1 === "pending" || val2 === "pending");
    }

    if (activeCall || isReturnGraceActive) {
        console.log(`[Socket Host Disconnect Timeout] Host ${userId} is currently on active Video Call or in 2-min Return window. Skipping auto-end for stream ${streamId}.`);
        return;
    }
    // #2: inside the host-away grace the heartbeat sweep decides (it ends the live when the grace runs out).
    if (await isHostAway(activeStream.streamId || streamId)) {
        console.log(`[Socket Host Disconnect Timeout] Host ${userId} is inside the host-away grace for stream ${streamId}. Skipping auto-end.`);
        return;
    }

    broadcastToStream(streamId, "stream_ended", {
        streamId,
        reason: "HOST_DISCONNECTED_TIMEOUT",
        message: "Live stream ended due to host network disconnection."
    });
    await endLiveStreamService({ id: activeStream.id, userId, reason: "HOST_DISCONNECTED_TIMEOUT" });
    console.log(`[Socket Host Disconnect Timeout] Successfully auto-ended live stream ${streamId} after network loss timeout.`);
});

registerDurableHandler(SHEET_UNMUTE_TIMER, async (key) => {
    const { streamId, userId: targetUserId } = splitStreamUserKey(key);
    const rawUser = await redisClient.hGet(`stream:sheet:${streamId}`, targetUserId);
    if (!rawUser) return;
    const userObj = JSON.parse(rawUser);
    if (userObj.mutedByHost) {
        await toggleUserSheetMuteService({ streamId, userId: targetUserId, muteState: false, mutedByHost: false });
        broadcastToStream(streamId, "sheet_mute_changed", {
            userId: targetUserId,
            isMuted: false
        });
        console.log(`[Socket] 30-minute auto-unmute triggered for user ${targetUserId} in stream ${streamId}`);
    }
});

// Party rooms (src/party): a seat kept through a network drop is freed when the grace ends; a host
// mute lifts after 30 minutes. Keys are "<streamId>:<userId>".
registerDurableHandler(PARTY_GRACE_TIMER, (key, payload) => partyService.onGraceTimer(key, payload));
registerDurableHandler(PARTY_MUTE_TIMER, (key) => partyService.onMuteTimer(key));
// Admin panel seat actions queued by ol-node-rest (remove from seat / mute / unmute).
registerDurableHandler(PARTY_ADMIN_TIMER, (key, payload) => partyService.onAdminAction(key, payload));

const checkUserRestriction = async (userId, type) => {
    try {
        if (typeof isUserRestrictedFast === 'function') {
            return await isUserRestrictedFast(userId, type);
        }
        const { isUserRestrictedFast: fn } = await import('./serviceAdmin.js');
        return await fn(userId, type);
    } catch (e) {
        console.error("[Socket Restriction Check Error]:", e.message);
        return null;
    }
};

const checkIsHostOrAdmin = async (streamId, userId) => {
    if (!userId) return false;
    try {
        const stream = await prisma.liveStream.findFirst({
            where: { streamId, endedAt: null }
        });
        if (!stream) return false;
        if (stream.userId === userId) return true;

        const isAdmin = await isStreamAdminService({ streamId, userId, hostUserId: stream.userId });
        return !!isAdmin;
    } catch (err) {
        console.error("checkIsHostOrAdmin check failed:", err.message);
    }
    return false;
};

export const setupLiveSockets = (io) => {
    ioInstance = io;
    startStreamHeartbeatMonitor(io);
    startTrafficSnapshot(io);
    startActiveStreamReconciler();
    startPartyReconciler();
    if (partyEnabled()) partyAudience.start();
    io.on("connection", (socket) => {
        // F02: the verified id, never the client's claim when a valid token exists.
        const userId = socketUserId(socket);
        if (userId) {
            socket.join(`user:${userId}`);
            console.log(`[Socket] User ${userId} joined personal channel user:${userId}`);
        }
        const party = attachPartySocket(socket, userId);

        socket.on("stream_heartbeat", async ({ streamId }) => {
            if (streamId) {
                await recordStreamHeartbeat(streamId, socket.data?.userId || userId);
            }
        });

        socket.on("join_stream", async ({ streamId }) => {
            socket.join(streamId);
            socket.join(LIVE_ROOMS_ALL); // F17: global announcements reach only sockets in a live room
            // Party banners go only to app builds with a party screen (partyClient.js).
            if (isPartyCapable(clientInfoFromSocket(socket))) socket.join(LIVE_ROOMS_PARTY);
            socket.data = socket.data || {};
            socket.data.streamId = streamId;
            socket.data.userId = userId;
            // Set again below for a non-stealth join; never carried over from an earlier live on this socket.
            socket.data.isHost = false;
            socket.data.dbStreamId = null;
            console.log(`[Socket] User ${userId || 'unknown'} joined stream room: ${streamId}`);
            await party.onJoin(streamId);
            // LIVE-71: a joining viewer learns at once whether the host is away, camera off, etc.
            liveStateForJoin(streamId).then((p) => { if (p) socket.emit(LIVE_STATE_EVENT, p); }).catch(() => { });

            if (userId) {
                try {
                    let username = "Guest";
                    let name = "Guest";
                    let isStealth = false;
                    let wealthLevel = 1;
                    let userPublicId = null;
                    const [user, walletLevelRow] = await Promise.all([
                        prisma.user.findUnique({
                            where: { id: userId },
                            select: {
                                publicId: true,
                                username: true,
                                firstName: true,
                                lastName: true,
                                privacyMysteryLive: true,
                                vipSubscriptionActive: true,
                                userLevel: {
                                    select: { wealthLevel: true }
                                }
                            }
                        }),
                        prisma.walletUserLevel.findUnique({
                            where: {
                                userId_levelType: {
                                    userId,
                                    levelType: LevelType.WEALTH
                                }
                            },
                            select: { currentLevel: true }
                        })
                    ]);
                    if (user) {
                        username = user.username;
                        name = `${user.firstName || ""} ${user.lastName || ""}`.trim() || user.username || "Guest";
                        userPublicId = user.publicId ? user.publicId.toString() : null;
                        isStealth = Boolean(user.privacyMysteryLive && user.vipSubscriptionActive);
                        wealthLevel = isStealth ? 0 : (walletLevelRow?.currentLevel ?? (user.userLevel?.wealthLevel || 1));
                    }
                    socket.data.isStealth = isStealth;
                    socket.data.wealthLevel = wealthLevel;
                    socket.data.publicId = userPublicId;

                    // Always add to history set in Redis for admin records
                    await redisClient.sAdd(`stream:history:${streamId}`, userId);

                    // Add to active set ONLY if NOT stealth
                    if (!isStealth) {
                        await redisClient.sAdd(`stream:active:${streamId}`, userId);

                        // Fetch the host ID of the stream to exclude them if needed
                        let hostId = null;
                        let dbStreamId = null;
                        const streamObj = await prisma.liveStream.findFirst({
                            where: { streamId, endedAt: null },
                            select: { id: true, userId: true }
                        });
                        if (streamObj) {
                            hostId = streamObj.userId;
                            dbStreamId = streamObj.id;
                        }

                        const isHost = Boolean(hostId && userId === hostId);
                        socket.data.isHost = isHost;
                        socket.data.dbStreamId = dbStreamId;

                        if (isHost) {
                            await redisClient.sRem(`stream:active:${streamId}`, userId);
                            if (redisClient.isOpen) {
                                // 1. Clear 30s disconnect grace timer
                                const disconnectTimerKey = `host:disconnect_timer:${streamId}`;
                                const pendingDisconnect = await redisClient.get(disconnectTimerKey);
                                if (pendingDisconnect) {
                                    console.log(`[Socket Host Reconnect] Host ${userId} reconnected to stream ${streamId}. Clearing disconnect timer.`);
                                    await redisClient.del(disconnectTimerKey).catch(() => { });
                                }
                                // #2: the host is back; the live shows in the list again.
                                if (await clearHostAway(streamId)) {
                                    console.log(`[Host Away] host ${userId} back in stream ${streamId} (join_stream).`);
                                }
                                // LIVE-70: the host is back in the room.
                                clearHostBackground(streamId, userId, { source: 'join_stream' }).catch(() => { });

                                // 2. Check and clear 2-minute Video Call Return Grace Timer
                                clearHostReturnTimeout(userId);
                                const returnTimerKey1 = `host:return_timer:${streamId}:${userId}`;
                                const returnTimerKey2 = `host:return_timer:${userId}`;
                                const val1 = await redisClient.get(returnTimerKey1);
                                const val2 = await redisClient.get(returnTimerKey2);
                                if (val1 === "pending" || val2 === "pending") {
                                    console.log(`[Socket Host Rejoin] Host ${userId} returned to stream ${streamId} within 2-minute window. Resuming live stream! ✅`);
                                    await Promise.all([
                                        redisClient.del(returnTimerKey1),
                                        redisClient.del(returnTimerKey2)
                                    ]).catch(() => { });

                                    // Broadcast HOST_LIVE_RESUMED to room
                                    broadcastToStream(streamId, "HOST_LIVE_RESUMED", {
                                        streamId,
                                        isPaused: false
                                    });
                                }
                            }
                        }
                    }

                    const viewerCount = await redisClient.sCard(`stream:active:${streamId}`);

                    if (isStealth) {
                        await getOrCreateSessionAlias(streamId, userId);
                        console.log(`[Socket] Stealth VIP User ${userId} joined room ${streamId} silently (No count increment, no join broadcast).`);
                    } else if (!socket.data.isHost) {
                        // Fetch active RIDE/Entry effect
                        let ride = null;
                        try {
                            const activeRide = await prisma.userActiveStoreItems.findUnique({
                                where: {
                                    userId_category: {
                                        userId,
                                        category: "RIDE"
                                    }
                                },
                                include: {
                                    userStoreItem: {
                                        include: {
                                            storeItem: true
                                        }
                                    }
                                }
                            });

                            if (activeRide && activeRide.userStoreItem && activeRide.userStoreItem.isActive) {
                                const expiresAt = new Date(activeRide.userStoreItem.expiresAt);
                                if (expiresAt > new Date()) {
                                    ride = {
                                        name: activeRide.userStoreItem.storeItem.name,
                                        effectUrl: activeRide.userStoreItem.storeItem.effectUrl,
                                        displayImageUrl: activeRide.userStoreItem.storeItem.displayImageUrl
                                    };
                                }
                            }
                        } catch (err) {
                            console.error("[EntryRide] Failed to fetch active entry ride:", err);
                        }
                        // Party rooms (unlimited listeners): one batched party_audience per room
                        // every 2 s instead of a per-listener user_joined + "X joined" chat line.
                        if (socket.data.partyStreamId === String(streamId)) {
                            await partyAudience.noteJoin(String(streamId), {
                                userId,
                                publicId: socket.data.publicId || null,
                                name,
                                username,
                                ride,
                                wealthLevel: socket.data.wealthLevel ?? 1
                            }).catch((err) => console.error("[Party] audience note failed:", err.message));
                            return;
                        }
                        // Broadcast user_joined to notify all clients to sync
                        broadcastToStream(streamId, "user_joined", {
                            userId,
                            publicId: socket.data.publicId || null,
                            name,
                            username,
                            viewerCount,
                            ride,
                            wealthLevel: socket.data.wealthLevel ?? 1
                        });

                        setImmediate(async () => {
                            try {
                                const systemMessage = await sendMessageService({
                                    streamId,
                                    senderId: SYSTEM_SENDER_ID,
                                    message: `${name} joined the room.`,
                                    replyToUserId: userId,
                                    replyToUsername: name
                                });
                                broadcastToStream(streamId, "new_message", systemMessage);
                            } catch (err) {
                                console.error("[Socket] Async join message error:", err.message);
                            }
                        });
                    }
                } catch (err) {
                    console.error("[Socket] join_stream handler error:", err.message);
                }
            }
        });

        socket.on("leave_stream", async ({ streamId }) => {
            socket.leave(streamId);
            // A late leave for the previous live (fast swipe) must not undo the join of the new one.
            if (leaveIsForCurrentStream(socket.data?.streamId, streamId)) {
                socket.leave(LIVE_ROOMS_ALL);
                socket.leave(LIVE_ROOMS_PARTY);
                if (socket.data) {
                    delete socket.data.streamId;
                }
            } else {
                console.log(`[Socket] Late leave_stream for ${streamId} from ${userId || 'unknown'}; still in ${socket.data.streamId}.`);
            }
            console.log(`[Socket] User ${userId || 'unknown'} left stream room: ${streamId}`);
            const partySid = socket.data?.partyStreamId;
            await party.onLeave(streamId);
            if (partySid) partyAudience.noteChange(partySid).catch(() => { });
            if (userId) {
                try {
                    // Only when they were on the sheet: every leave used to broadcast to the whole room.
                    if (await removeUserFromSheetService({ streamId, userId })) {
                        broadcastToStream(streamId, "user_left_sheet", { userId });
                    }
                } catch (err) {
                    console.error("[Socket] Remove from sheet on leave_stream failed:", err.message);
                }
                if (socket.data && socket.data.isStealth) {
                    await removeSessionAlias(streamId, userId);
                }
            }
        });

        // #2 host-away grace (hostAway.js): the host's app is going to the background / is back.
        socket.on("host_background", async ({ streamId } = {}) => {
            try {
                markHostBackground(streamId, userId, { source: 'socket' }).catch(() => { });
                const r = await markHostAway(streamId, userId, { prisma });
                if (r.ok) {
                    console.log(`[Host Away] host ${userId} backgrounded stream ${r.streamIdKey}; grace ${r.graceMs} ms.`);
                } else if (r.why !== 'off') {
                    console.log(`[Host Away] host_background from ${userId || 'unknown'} for ${streamId} ignored (${r.why}).`);
                }
            } catch (err) {
                console.error("[Host Away] host_background failed:", err.message);
            }
        });

        socket.on("host_foreground", async ({ streamId } = {}) => {
            try {
                if (!userId || !streamId) return;
                clearHostBackground(streamId, userId, { source: 'socket host_foreground' }).catch(() => { });
                const stream = await prisma.liveStream.findFirst({
                    where: liveStreamWhere(streamId),
                    select: { id: true, streamId: true, userId: true }
                });
                if (!stream || stream.userId !== userId) return;
                if (await clearHostAway(stream.streamId || stream.id)) {
                    console.log(`[Host Away] host ${userId} back in stream ${stream.streamId || stream.id} (host_foreground).`);
                }
            } catch (err) {
                console.error("[Host Away] host_foreground failed:", err.message);
            }
        });

        // LIVE-71: the host's app is minimizing / restoring the live (camera moves to or from the
        // small window), and the host's own upload as judged by the app's window rule.
        socket.on("host_switching", (data) => {
            handleHostSwitching(socket, userId, data).catch(() => { });
        });
        socket.on("host_net", (data) => {
            handleHostNet(socket, userId, data).catch(() => { });
        });

        // BE-09: the app reports its own LiveKit quality; viewers / the call partner get a notice.
        socket.on("network_quality", (data) => {
            handleClientQuality(socket, data).catch(() => { });
        });

        socket.on("disconnect", async () => {
            // Server shutdown/deploy (LIVE-09 L6): the close is ours. Keep seats, viewer
            // sets and the stream as they are; clients reconnect and re-join. This is
            // what an abrupt pm2 restart always did (no disconnect handlers ran).
            // Party presence only lowers its socket count then (seats stay; see partySocket.js).
            const partySid = socket.data?.partyStreamId;
            await party.onDisconnect(isShuttingDown());
            if (isShuttingDown()) return;
            if (partySid) partyAudience.noteChange(partySid).catch(() => { });

            console.log(`[Socket] User ${userId || 'unknown'} disconnected`);
            if (socket.data && socket.data.streamId && socket.data.userId) {
                const { streamId, userId, isStealth, isHost, dbStreamId } = socket.data;

                // If disconnected user is Host, start network loss disconnect timer
                // (kept in lockstep with the heartbeat-lost grace, HOST_DISCONNECT_TIMEOUT_MS)
                if (isHost) {
                    console.warn(`[Socket Host Disconnect] Host ${userId} disconnected from stream ${streamId}. Starting ${HOST_DISCONNECT_TIMEOUT_MS}ms network loss timer.`);
                    const timerKey = `host:disconnect_timer:${streamId}`;
                    if (redisClient.isOpen) {
                        await redisClient.set(timerKey, "pending", { EX: Math.ceil(HOST_DISCONNECT_TIMEOUT_MS / 1000) }).catch(() => { });
                    }

                    // Durable (LIVE-09 L4): fires on any node, even after a restart.
                    await scheduleDurable(
                        HOST_DISCONNECT_TIMER,
                        `${streamId}:${userId}`,
                        Date.now() + HOST_DISCONNECT_TIMEOUT_MS,
                        { dbStreamId: dbStreamId || null }
                    );
                }

                try {
                    if (await removeUserFromSheetService({ streamId, userId })) {
                        broadcastToStream(streamId, "user_left_sheet", { userId });
                    }
                } catch (sheetErr) {
                    // Ignore if not on sheet
                }
                try {
                    await leaveStreamService({ streamId, userId });
                    await removeSessionAlias(streamId, userId);
                    console.log(`[Socket] Cleaned up disconnected user ${userId} from stream ${streamId}`);
                } catch (err) {
                    console.error("[Socket] Disconnect database cleanup error:", err.message);
                }
            }
        });

        // --- AUDIO SHEET EVENTS ---

        // Host/Admin invites a viewer to the sheet
        socket.on("invite_to_sheet", async ({ streamId, targetUserId }) => {
            try {
                const isAuthorized = await checkIsHostOrAdmin(streamId, userId);
                if (!isAuthorized) {
                    console.warn(`[Socket] Unauthorized invite_to_sheet by user ${userId} in stream ${streamId}`);
                    return;
                }

                const isTargetAudioRestricted = await checkUserRestriction(targetUserId, 'LIVE_AUDIO_MUTE');
                if (isTargetAudioRestricted) {
                    console.log(`[Socket] Blocked Host ${userId} from inviting user ${targetUserId} due to active LIVE_AUDIO_MUTE restriction`);
                    socket.emit("error", { message: "This user is restricted by Admin from joining live audio seats." });
                    return;
                }

                const hostUser = await prisma.user.findUnique({
                    where: { id: userId },
                    select: { username: true, firstName: true, lastName: true }
                });
                const hostName = hostUser ? (`${hostUser.firstName || ""} ${hostUser.lastName || ""}`.trim() || hostUser.username || "Host/Admin") : "Host/Admin";
                const hostUsername = hostUser ? hostUser.username : "Host/Admin";
                // accept_sheet_invite honours only an invite stored here (sheetInvite.js).
                await recordSheetInvite({ streamId, userId: targetUserId, inviterId: userId });
                ioInstance.to(`user:${targetUserId}`).emit("sheet_invite_received", {
                    streamId,
                    name: hostName,
                    hostName,
                    hostUsername
                });
                console.log(`[Socket] Host/Admin ${userId} invited user ${targetUserId} to sheet in stream ${streamId}`);
            } catch (err) {
                console.error("[Socket] invite_to_sheet failed:", err.message);
            }
        });

        // Viewer declines host's invite
        socket.on("decline_sheet_invite", async ({ streamId }) => {
            try {
                await clearSheetInvite({ streamId, userId });
                const user = await prisma.user.findUnique({
                    where: { id: userId },
                    select: { username: true, firstName: true, lastName: true, privacyMysteryLive: true, vipSubscriptionActive: true }
                });
                const isStealth = Boolean(user?.privacyMysteryLive && user?.vipSubscriptionActive);
                const displayUsername = isStealth ? (await getOrCreateSessionAlias(streamId, userId) || "Mystery User") : (user ? (`${user.firstName || ""} ${user.lastName || ""}`.trim() || user.username || "Guest") : "Guest");
                const stream = await prisma.liveStream.findFirst({
                    where: { streamId, endedAt: null }
                });
                if (stream) {
                    ioInstance.to(`user:${stream.userId}`).emit("sheet_invite_declined", {
                        name: displayUsername,
                        username: displayUsername
                    });
                    const adminIds = await getStreamAdminsService({ streamId });
                    for (const adminId of adminIds) {
                        ioInstance.to(`user:${adminId}`).emit("sheet_invite_declined", {
                            name: displayUsername,
                            username: displayUsername
                        });
                    }
                }
            } catch (err) {
                console.error("[Socket] decline_sheet_invite failed:", err.message);
            }
        });

        // Viewer accepts host's invite
        socket.on("accept_sheet_invite", async ({ streamId }) => {
            try {
                const isAudioRestricted = await checkUserRestriction(userId, 'LIVE_AUDIO_MUTE');
                if (isAudioRestricted) {
                    console.log(`[Socket] Blocked user ${userId} from accepting sheet invite due to active LIVE_AUDIO_MUTE restriction`);
                    socket.emit("error", { message: "You are restricted by Admin from joining live audio seats." });
                    return;
                }

                const user = await prisma.user.findUnique({
                    where: { id: userId },
                    select: { publicId: true, username: true, firstName: true, lastName: true, privacyMysteryLive: true, vipSubscriptionActive: true }
                });
                // Only with a real invite, or as ol_app's echo after an approved request (already seated).
                const decision = await resolveSheetInviteAccept({ streamId, userId });
                if (decision.action === "REJECT") {
                    console.warn(`[Socket] accept_sheet_invite without an invite by user ${userId} in stream ${streamId}: refused`);
                    socket.emit("error", { code: "NO_INVITE", message: "This mic invite has expired. Ask the host to invite you again." });
                    return;
                }

                const isStealth = Boolean(user?.privacyMysteryLive && user?.vipSubscriptionActive);
                const displayUsername = isStealth ? (await getOrCreateSessionAlias(streamId, userId) || "Mystery User") : (user ? (`${user.firstName || ""} ${user.lastName || ""}`.trim() || user.username || "Guest") : "Guest");
                // Already seated: keep the seat as it is (a rewrite would lift a host mute).
                if (decision.action === "SEAT") {
                    await addUserToSheetService({ streamId, userId, username: displayUsername });
                }
                broadcastToStream(streamId, "user_joined_sheet", {
                    userId: isStealth ? null : userId,
                    publicId: roomPublicId(user),
                    name: displayUsername,
                    username: displayUsername,
                    isMuted: decision.action === "ALREADY_SEATED" ? Boolean(decision.seat?.isMuted) : false,
                    isMystery: isStealth
                });
                console.log(`[Socket] User ${userId} accept_sheet_invite (${decision.action}) in stream ${streamId}`);
            } catch (err) {
                console.error("[Socket] accept_sheet_invite failed:", err.message);
            }
        });

        // Host/Admin toggles mic permission mode (permission required vs direct join)
        socket.on("toggle_mic_permission", async ({ streamId, micPermissionRequired }) => {
            try {
                const isAuthorized = await checkIsHostOrAdmin(streamId, userId);
                if (!isAuthorized) {
                    console.warn(`[Socket] Unauthorized toggle_mic_permission by user ${userId} in stream ${streamId}`);
                    return;
                }
                const isRequired = await setMicPermissionService({ streamId, micPermissionRequired });
                console.log(`[Socket] Host/Admin ${userId} set micPermissionRequired to ${isRequired} in stream ${streamId}`);
            } catch (err) {
                console.error("[Socket] toggle_mic_permission failed:", err.message);
            }
        });

        // Host/Admin toggles chat permission mode (EVERYONE, ALL_MUTED, FOLLOWERS_ONLY, ADMINS_ONLY)
        socket.on("set_chat_permission", async ({ streamId, mode }) => {
            try {
                const isAuthorized = await checkIsHostOrAdmin(streamId, userId);
                if (!isAuthorized) {
                    console.warn(`[Socket] Unauthorized set_chat_permission by user ${userId} in stream ${streamId}`);
                    return;
                }
                const updatedMode = await setChatPermissionService({ streamId, mode });
                broadcastToStream(streamId, "chat_permission_changed", {
                    streamId,
                    chatPermissionMode: updatedMode
                });
                console.log(`[Socket] Host/Admin ${userId} set chatPermissionMode to ${updatedMode} in stream ${streamId}`);
            } catch (err) {
                console.error("[Socket] set_chat_permission failed:", err.message);
            }
        });

        // Viewer requests to join the sheet (or directly joins if mic permission is not required)
        socket.on("request_to_join_sheet", async ({ streamId }) => {
            try {
                const isAudioRestricted = await checkUserRestriction(userId, 'LIVE_AUDIO_MUTE');
                if (isAudioRestricted) {
                    console.log(`[Socket] Blocked user ${userId} from requesting sheet join due to active LIVE_AUDIO_MUTE restriction`);
                    socket.emit("error", { message: "You are restricted by Admin from joining live audio seats." });
                    return;
                }

                const user = await prisma.user.findUnique({
                    where: { id: userId },
                    select: { publicId: true, username: true, firstName: true, lastName: true, privacyMysteryLive: true, vipSubscriptionActive: true }
                });
                const isStealth = Boolean(user?.privacyMysteryLive && user?.vipSubscriptionActive);
                const realUsername = user ? (`${user.firstName || ""} ${user.lastName || ""}`.trim() || user.username || "Guest") : "Guest";
                const displayUsername = isStealth ? (await getOrCreateSessionAlias(streamId, userId) || "Mystery User") : realUsername;
                const stream = await prisma.liveStream.findFirst({
                    where: { streamId, endedAt: null }
                });
                if (stream) {
                    const micPermissionRequired = await getMicPermissionService({ streamId });

                    if (!micPermissionRequired) {
                        // Direct Join Mode: Add user to audio sheet immediately without requiring host approval
                        await addUserToSheetService({ streamId, userId, username: displayUsername });
                        ioInstance.to(`user:${userId}`).emit("sheet_request_accepted", { streamId });
                        broadcastToStream(streamId, "user_joined_sheet", {
                            userId: isStealth ? null : userId,
                            publicId: roomPublicId(user),
                            name: displayUsername,
                            username: displayUsername,
                            isMuted: false,
                            isMystery: isStealth
                        });
                        console.log(`[Socket] Direct Mic Join: User ${userId} (${displayUsername}) joined sheet automatically in stream ${streamId}`);
                    } else {
                        const isRequesterAdmin = await isStreamAdminService({ streamId, userId, hostUserId: stream.userId });

                        if (isRequesterAdmin) {
                            // Admin requesting mic seat -> Send notification ONLY to Host
                            ioInstance.to(`user:${stream.userId}`).emit("sheet_request_received", {
                                userId,
                                name: realUsername,
                                username: realUsername,
                                isAdminRequest: true,
                                isMystery: false
                            });
                            console.log(`[Socket] Room Admin ${userId} (${realUsername}) requested mic seat. Host notified.`);
                        } else {
                            // Normal viewer requesting mic seat -> Send to Host and all Admins
                            ioInstance.to(`user:${stream.userId}`).emit("sheet_request_received", {
                                userId,
                                name: realUsername,
                                username: realUsername,
                                isAdminRequest: false,
                                isMystery: false
                            });
                            const adminIds = await getStreamAdminsService({ streamId, hostUserId: stream.userId });
                            for (const adminId of adminIds) {
                                if (adminId !== userId) {
                                    ioInstance.to(`user:${adminId}`).emit("sheet_request_received", {
                                        userId,
                                        name: realUsername,
                                        username: realUsername,
                                        isAdminRequest: false,
                                        isMystery: false
                                    });
                                }
                            }
                            console.log(`[Socket] Viewer ${userId} (${realUsername}) requested mic seat. Host and admins notified.`);
                        }
                    }
                }
            } catch (err) {
                console.error("[Socket] request_to_join_sheet failed:", err.message);
            }
        });

        // Host/Admin accepts viewer's request to join sheet
        socket.on("accept_sheet_request", async ({ streamId, targetUserId }) => {
            try {
                const isAuthorized = await checkIsHostOrAdmin(streamId, userId);
                if (!isAuthorized) {
                    console.warn(`[Socket] Unauthorized accept_sheet_request by user ${userId} in stream ${streamId}`);
                    return;
                }

                const stream = await prisma.liveStream.findFirst({
                    where: { streamId, endedAt: null }
                });
                if (!stream) return;

                const isTargetAdmin = await isStreamAdminService({ streamId, userId: targetUserId, hostUserId: stream.userId });
                const isHost = userId === stream.userId;

                if (isTargetAdmin && !isHost) {
                    console.log(`[Socket] Blocked Admin ${userId} from accepting mic request of target Admin ${targetUserId}`);
                    socket.emit("error", { message: "Only the Host can approve a Room Admin's mic request." });
                    return;
                }

                const isTargetAudioRestricted = await checkUserRestriction(targetUserId, 'LIVE_AUDIO_MUTE');
                if (isTargetAudioRestricted) {
                    console.log(`[Socket] Blocked Host from accepting sheet request for user ${targetUserId} due to active LIVE_AUDIO_MUTE restriction`);
                    socket.emit("error", { message: "This user is restricted by Admin from joining live audio seats." });
                    return;
                }

                const user = await prisma.user.findUnique({
                    where: { id: targetUserId },
                    select: { publicId: true, username: true, firstName: true, lastName: true, privacyMysteryLive: true, vipSubscriptionActive: true }
                });
                const isStealth = Boolean(user?.privacyMysteryLive && user?.vipSubscriptionActive);
                const displayUsername = isStealth ? (await getOrCreateSessionAlias(streamId, targetUserId) || "Mystery User") : (user ? (`${user.firstName || ""} ${user.lastName || ""}`.trim() || user.username || "Guest") : "Guest");
                await addUserToSheetService({ streamId, userId: targetUserId, username: displayUsername });
                ioInstance.to(`user:${targetUserId}`).emit("sheet_request_accepted", { streamId });
                broadcastToStream(streamId, "user_joined_sheet", {
                    userId: isStealth ? null : targetUserId,
                    publicId: roomPublicId(user),
                    name: displayUsername,
                    username: displayUsername,
                    isMuted: false,
                    isMystery: isStealth
                });
                console.log(`[Socket] Host/Admin accepted sheet request for ${targetUserId} in stream ${streamId}`);
            } catch (err) {
                console.error("[Socket] accept_sheet_request failed:", err.message);
            }
        });

        // Host/Admin rejects viewer's request to join sheet
        socket.on("reject_sheet_request", async ({ streamId, targetUserId }) => {
            try {
                const isAuthorized = await checkIsHostOrAdmin(streamId, userId);
                if (!isAuthorized) {
                    console.warn(`[Socket] Unauthorized reject_sheet_request by user ${userId} in stream ${streamId}`);
                    return;
                }
                ioInstance.to(`user:${targetUserId}`).emit("sheet_request_rejected", { streamId });
                console.log(`[Socket] Host/Admin rejected sheet request for ${targetUserId} in stream ${streamId}`);
            } catch (err) {
                console.error("[Socket] reject_sheet_request failed:", err.message);
            }
        });

        // Host/Admin toggles a user's mute state
        socket.on("toggle_sheet_mute", async ({ streamId, targetUserId, muteState }) => {
            try {
                const isAuthorized = await checkIsHostOrAdmin(streamId, userId);
                if (!isAuthorized) {
                    console.warn(`[Socket] Unauthorized toggle_sheet_mute by user ${userId} in stream ${streamId}`);
                    return;
                }

                // If Host/Admin attempts to UNMUTE (muteState === false), check if target user is restricted by Admin
                if (!muteState) {
                    const isTargetAudioRestricted = await checkUserRestriction(targetUserId, 'LIVE_AUDIO_MUTE');
                    if (isTargetAudioRestricted) {
                        console.log(`[Socket] Blocked Host/Admin ${userId} from unmuting user ${targetUserId} due to active Admin LIVE_AUDIO_MUTE restriction`);
                        socket.emit("error", { message: "User is restricted by Admin from speaking in live audio seats." });
                        return;
                    }
                }

                const updatedUser = await toggleUserSheetMuteService({ streamId, userId: targetUserId, muteState, mutedByHost: muteState });
                if (updatedUser) {
                    broadcastToStream(streamId, "sheet_mute_changed", {
                        userId: targetUserId,
                        isMuted: muteState
                    });
                    console.log(`[Socket] Host/Admin set muteState to ${muteState} (mutedByHost: ${muteState}) for user ${targetUserId} in stream ${streamId}`);

                    // System Chat Message Broadcast
                    setImmediate(async () => {
                        try {
                            const [operatorUser, targetUser] = await Promise.all([
                                prisma.user.findUnique({ where: { id: userId }, select: { username: true, firstName: true, lastName: true } }),
                                prisma.user.findUnique({ where: { id: targetUserId }, select: { username: true, firstName: true, lastName: true } })
                            ]);
                            const operatorName = operatorUser ? (`${operatorUser.firstName || ""} ${operatorUser.lastName || ""}`.trim() || operatorUser.username || "Host/Admin") : "Host/Admin";
                            const targetName = targetUser ? (`${targetUser.firstName || ""} ${targetUser.lastName || ""}`.trim() || targetUser.username || "User") : "User";

                            const muteMsgText = muteState
                                ? `${targetName} has been muted by ${operatorName}.`
                                : `${targetName} has been unmuted by ${operatorName}.`;

                            const systemMessage = await sendMessageService({
                                streamId,
                                senderId: SYSTEM_SENDER_ID,
                                message: muteMsgText,
                                replyToUserId: targetUserId,
                                replyToUsername: targetName
                            });

                            broadcastToStream(streamId, "new_message", systemMessage);
                        } catch (msgErr) {
                            console.error("[Socket Mute Message Error]:", msgErr.message);
                        }
                    });

                    const timerKey = `${streamId}:${targetUserId}`;
                    if (muteState) {
                        // (Re)schedule the 30-minute auto-unmute; replaces any earlier one.
                        await scheduleDurable(SHEET_UNMUTE_TIMER, timerKey, Date.now() + SHEET_UNMUTE_MS);
                    } else {
                        // Host manually unmuted - clear timer
                        await cancelDurable(SHEET_UNMUTE_TIMER, timerKey);
                    }
                }
            } catch (err) {
                console.error("[Socket] toggle_sheet_mute failed:", err.message);
            }
        });

        // Speaker toggles their own mute state
        socket.on("toggle_self_mute", async ({ streamId, muteState }) => {
            try {
                // If user has LIVE_AUDIO_MUTE restriction, prevent unmuting
                const isAudioRestricted = await checkUserRestriction(userId, 'LIVE_AUDIO_MUTE');
                if (isAudioRestricted && !muteState) {
                    console.log(`[Socket] Rejected self-unmute request for user ${userId} due to active LIVE_AUDIO_MUTE restriction`);
                    socket.emit("error", { message: "You are restricted from speaking in live audio seats." });
                    return;
                }

                // Get the current sheet status from Redis first
                const rawUser = await redisClient.hGet(`stream:sheet:${streamId}`, userId);
                if (rawUser) {
                    const userObj = JSON.parse(rawUser);
                    if (userObj.mutedByHost && !muteState) {
                        // Check if 30 minutes have passed
                        if (userObj.mutedUntil && Date.now() >= userObj.mutedUntil) {
                            userObj.mutedByHost = false;
                            userObj.mutedUntil = null;
                        } else {
                            const minutesLeft = userObj.mutedUntil ? Math.ceil((userObj.mutedUntil - Date.now()) / 60000) : 30;
                            console.log(`[Socket] Rejected self-unmute request for user ${userId} since they are muted by host (${minutesLeft} mins left)`);
                            return;
                        }
                    }
                }

                const updatedUser = await toggleUserSheetMuteService({ streamId, userId, muteState, mutedByHost: false });
                if (updatedUser) {
                    broadcastToStream(streamId, "sheet_mute_changed", {
                        userId,
                        isMuted: muteState
                    });
                    console.log(`[Socket] User ${userId} self-set muteState to ${muteState} in stream ${streamId}`);
                }
            } catch (err) {
                console.error("[Socket] toggle_self_mute failed:", err.message);
            }
        });

        // Host/Admin removes user from sheet
        socket.on("remove_from_sheet", async ({ streamId, targetUserId }) => {
            try {
                const isAuthorized = await checkIsHostOrAdmin(streamId, userId);
                if (!isAuthorized) {
                    console.warn(`[Socket] Unauthorized remove_from_sheet by user ${userId} in stream ${streamId}`);
                    return;
                }
                await removeUserFromSheetService({ streamId, userId: targetUserId });
                broadcastToStream(streamId, "user_left_sheet", { userId: targetUserId });
                console.log(`[Socket] Host/Admin removed user ${targetUserId} from sheet in stream ${streamId}`);
            } catch (err) {
                console.error("[Socket] remove_from_sheet failed:", err.message);
            }
        });

        // Host toggles their camera ON/OFF state
        socket.on("toggle_camera_state", async ({ streamId, isCameraOn }) => {
            try {
                // SEC-09: camera-off time is subtracted from the host's counted duration, so only
                // the host may toggle it (ol_app only emits this from the host screens).
                const streamObj = await getLiveStreamService({ id: streamId });
                if (
                    (!streamObj || streamObj.userId !== userId) &&
                    rejectNotOwner("camera_toggle", `user=${userId} stream=${streamId} host=${streamObj?.userId ?? 'unknown'}`)
                ) {
                    return;
                }
                await handleCameraStateChangeService({ streamId, isCameraOn, userId });
                broadcastToStream(streamId, "camera_state_changed", {
                    userId,
                    isCameraOn: Boolean(isCameraOn)
                });
                publishLiveState(streamObj?.streamId || streamId).catch(() => { });
                console.log(`[Socket] Host ${userId} toggled camera state to ${isCameraOn} in stream ${streamId}`);
            } catch (err) {
                console.error("[Socket] toggle_camera_state failed:", err.message);
            }
        });

        // Speaker voluntarily leaves sheet
        socket.on("leave_sheet", async ({ streamId }) => {
            try {
                await removeUserFromSheetService({ streamId, userId });
                broadcastToStream(streamId, "user_left_sheet", { userId });
                console.log(`[Socket] User ${userId} voluntarily left sheet in stream ${streamId}`);
            } catch (err) {
                console.error("[Socket] leave_sheet failed:", err.message);
            }
        });

        // Host/Admin clears chat
        socket.on("clear_chat", async ({ streamId }) => {
            try {
                const isAuthorized = await checkIsHostOrAdmin(streamId, userId);
                if (!isAuthorized) {
                    console.warn(`[Socket] Unauthorized clear_chat by user ${userId} in stream ${streamId}`);
                    return;
                }
                const clearedAt = new Date().toISOString();
                await redisClient.set(`stream:chat_cleared:${streamId}`, clearedAt);
                broadcastToStream(streamId, "chat_cleared", { clearedAt });
                console.log(`[Socket] Host/Admin ${userId} cleared chat for stream ${streamId} at ${clearedAt}`);

                setImmediate(async () => {
                    try {
                        const streamObj = await getLiveStreamService({ id: streamId });
                        const isHost = Boolean(streamObj && streamObj.userId === userId);
                        const clearMsgText = isHost
                            ? "The host cleared all room messages."
                            : "The admin cleared all room messages.";

                        const systemMessage = await sendMessageService({
                            streamId,
                            senderId: SYSTEM_SENDER_ID,
                            message: clearMsgText
                        });

                        broadcastToStream(streamId, "new_message", systemMessage);
                    } catch (msgErr) {
                        console.error("[Clear Chat System Message Error]:", msgErr.message);
                    }
                });
            } catch (err) {
                console.error("[Socket] clear_chat failed:", err.message);
            }
        });

        // Unified Send Gift Socket Handler (Handles both Normal & Lucky gifts)
        socket.on("send_gift", async ({ streamId, receiverId, targetUserId, giftId, count = 1, comboCount = 1, clientTxId = null }) => {
            try {
                if (!userId) {
                    return socket.emit("error", { message: "Unauthorized socket user" });
                }

                const giftCount = count || comboCount || 1;
                const result = await sendStreamGiftService({
                    streamDbId: streamId,
                    senderId: userId,
                    giftId,
                    targetUserId: targetUserId || receiverId,
                    count: giftCount,
                    clientTxId
                });

                const emitLuckyOrGift = () => {
                    broadcastToStream(streamId, "GIFT_SENT", result.socketPayload);
                    if (result.luckyWin) {
                        broadcastToStream(streamId, "LUCKY_GIFT_WIN", result.luckyWin);
                        console.log(`[Socket Lucky Gift Win] Broadcast LUCKY_GIFT_WIN in stream ${streamId} for winner ${result.luckyWin.senderId}: ${result.luckyWin.rewardCoins} coins`);
                    }
                };
                // F6: lucky sends emit at most once per transactionId.
                if (result.isLucky) {
                    await withLuckyEmitOnce(result.transactionId, emitLuckyOrGift);
                } else {
                    emitLuckyOrGift();
                }

                const progressData = (result.socketPayload && result.socketPayload.galleryProgress) || result.galleryProgress || result.galleryProgressUpdate;
                if (progressData) {
                    broadcastToStream(streamId, "GIFT_GALLERY_UPDATE", progressData);
                    broadcastToStream(streamId, "GIFT_GALLERY_PROGRESS_UPDATED", progressData);
                    console.log(`[Socket Gift Gallery] Broadcast GIFT_GALLERY_UPDATE & GIFT_GALLERY_PROGRESS_UPDATED in stream ${streamId}`);
                }
            } catch (err) {
                console.error("[Socket] send_gift failed:", err.message);
                socket.emit("error", { message: clientMessage(err) });
            }
        });

        // Send Lucky Gift Socket Handler
        socket.on("send_lucky_gift", async ({ streamId, receiverId, giftId, comboCount = 1, clientTxId = null }) => {
            try {
                if (!userId) {
                    return socket.emit("error", { message: "Unauthorized socket user" });
                }

                const result = await sendLuckyGiftService({
                    senderId: userId,
                    receiverId,
                    streamId,
                    giftId,
                    comboCount,
                    clientTxId
                });

                const user = await prisma.user.findUnique({
                    where: { id: userId },
                    select: { username: true, firstName: true, lastName: true, privacyMysteryLive: true, vipSubscriptionActive: true }
                });
                const isStealth = Boolean(user?.privacyMysteryLive && user?.vipSubscriptionActive);
                const nameStr = `${user?.firstName || ""} ${user?.lastName || ""}`.trim();
                const displaySenderName = isStealth ? (await getOrCreateSessionAlias(streamId, userId) || "Mystery Gifter") : (nameStr || user?.username || "User");

                const receiverUser = receiverId ? await prisma.user.findUnique({ where: { id: receiverId }, select: { username: true, name: true, firstName: true, lastName: true } }) : null;
                const receiverNameStr = `${receiverUser?.firstName || ""} ${receiverUser?.lastName || ""}`.trim();
                const receiverName = receiverNameStr || receiverUser?.name || receiverUser?.username || "Host";

                // F6: lucky extras + LUCKY_GIFT_WIN at most once per transactionId.
                await withLuckyEmitOnce(result.transactionId, () => {
                    if (result.breakdownArray.length <= 1) {
                        broadcastToStream(streamId, "lucky_gift_single_result", {
                            senderId: isStealth ? null : userId,
                            senderName: displaySenderName,
                            receiverId,
                            gift: result.gift,
                            totalCost: result.totalCost,
                            totalRewardCoins: result.totalRewardCoins,
                            category: result.category,
                            isMystery: isStealth
                        });
                    } else {
                        let cumulativeCoins = 0;
                        for (let i = 0; i < result.breakdownArray.length; i++) {
                            const stepCoins = result.breakdownArray[i];
                            cumulativeCoins += stepCoins;
                            broadcastToStream(streamId, "lucky_gift_combo_step", {
                                senderId: isStealth ? null : userId,
                                senderName: displaySenderName,
                                receiverId,
                                gift: result.gift,
                                stepIndex: i + 1,
                                totalSteps: result.breakdownArray.length,
                                stepRewardCoins: stepCoins,
                                accumulatedRewardCoins: cumulativeCoins,
                                totalRewardCoins: result.totalRewardCoins,
                                isMystery: isStealth
                            });
                        }
                    }

                    if (result.luckyWin) {
                        result.luckyWin.senderName = displaySenderName;
                        result.luckyWin.receiverName = receiverName;
                        broadcastToStream(streamId, "LUCKY_GIFT_WIN", result.luckyWin);
                        console.log(`[Socket Lucky Gift Win] Broadcast LUCKY_GIFT_WIN in stream ${streamId} for winner ${userId}: ${result.luckyWin.rewardCoins} coins`);
                    }
                });



                // Global Announcement Trigger if Lucky Gift Total Cost >= 300,000 Coins
                const luckyTotalCost = Number(result.totalCost || 0);
                if (luckyTotalCost >= 300000) {
                    setImmediate(async () => {
                        try {
                            const streamObj = await prisma.liveStream.findFirst({
                                where: { streamId, endedAt: null },
                                select: { userId: true }
                            });
                            let hostName = "Host";
                            if (streamObj) {
                                const hostUser = await prisma.user.findUnique({
                                    where: { id: streamObj.userId },
                                    select: { username: true }
                                });
                                hostName = hostUser?.username || "Host";
                            }

                            const announcementData = {
                                type: "HIGH_VALUE_GIFT",
                                data: {
                                    senderName: displaySenderName,
                                    senderAvatarUrl: user?.avatarUrl || null,
                                    giftName: result.gift?.name || "Lucky Gift",
                                    giftDisplayImageUrl: result.gift?.displayImageUrl || null,
                                    coinCost: luckyTotalCost,
                                    hostName: hostName,
                                    streamId: streamId
                                }
                            };

                            console.log(`[Socket Global Announcement] 🚀 Triggering High Value Gift Announcement! Total Cost: ${luckyTotalCost} Coins`);
                            await broadcastGlobalMessage("GLOBAL_ANNOUNCEMENT", announcementData);
                            await broadcastGlobalMessage("GLOBAL_GIFT_ANNOUNCEMENT", announcementData);
                            await broadcastGlobalMessage("global_announcement", announcementData);
                        } catch (annErr) {
                            console.error("[Socket Global Announcement Error]:", annErr.message);
                        }
                    });
                }

                console.log(`[Socket] Lucky Gift sent successfully by ${userId} (${displaySenderName}) in stream ${streamId}`);
            } catch (err) {
                console.error("[Socket] send_lucky_gift failed:", err.message);
                socket.emit("error", { message: clientMessage(err) });
            }
        });
    });
};

export const broadcastToStream = (streamId, eventName, data) => {
    if (!ioInstance) {
        console.warn("[Socket] Socket.IO instance not initialized for live streaming!");
        return;
    }
    // LIVE-34: sockets only ever join `user:<id>` and the bare stream id (join_stream), so the old
    // second emit to `stream:<id>` reached no one and cost an extra Redis-adapter publish.
    ioInstance.to(streamId).emit(eventName, data);
    if (eventName === "stream_ended") sendEndedState(streamId, data);
};

/** LIVE-71: every stream_ended also goes out as live_state `ended` (same reason and message). */
export const sendEndedState = (streamId, data) => {
    if (!ioInstance || !streamId) return;
    liveStateMode()
        .then((mode) => {
            if (mode === "enforce") ioInstance.to(String(streamId)).emit(LIVE_STATE_EVENT, endedPayload(String(streamId), data));
        })
        .catch(() => { });
};

/**
 * F17: every socket that joined a live room is also in this room. The app handles the global events
 * (GLOBAL_ANNOUNCEMENT, GLOBAL_MESSAGE_SENT) only on the live-room screen, so sending them to these
 * sockets instead of every connected socket changes nothing for users and skips idle ones.
 */
export const LIVE_ROOMS_ALL = "live:rooms:all";
/** The party-capable subset of LIVE_ROOMS_ALL: banners that point at a party room go here only. */
export const LIVE_ROOMS_PARTY = "live:rooms:party";

/** Room a global event goes to: party banners skip app builds without a party screen. */
export const globalRoomFor = (data, env = process.env) =>
    bannerRoomType(data) === "PARTY" && partyGateOn(env) ? LIVE_ROOMS_PARTY : LIVE_ROOMS_ALL;

/** Event names the app listens to; others had no listener and only cost bandwidth (F17). */
const GLOBAL_EVENTS_WITH_LISTENERS = new Set(["GLOBAL_ANNOUNCEMENT", "GLOBAL_MESSAGE_SENT"]);

export const broadcastGlobalMessage = async (eventName, data) => {
    if (!ioInstance) {
        console.warn("[Socket] Socket.IO instance not initialized for live streaming!");
        return;
    }
    if (!GLOBAL_EVENTS_WITH_LISTENERS.has(eventName)) return;
    try {
        ioInstance.to(globalRoomFor(data)).emit(eventName, data);
    } catch (err) {
        console.error("Failed to broadcast global message:", err.message);
    }
};

export const forceLeaveRoom = async (userId, roomName) => {
    if (!ioInstance) return;
    const userSockets = await ioInstance.in(`user:${userId}`).fetchSockets();
    for (const s of userSockets) {
        s.leave(roomName);
        s.leave(LIVE_ROOMS_ALL);
        s.leave(LIVE_ROOMS_PARTY);
        if (s.data) {
            delete s.data.streamId;
        }
    }
};
