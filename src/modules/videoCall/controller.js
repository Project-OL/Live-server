import { initiateCallSchema, acceptCallSchema, rejectCallSchema, endCallSchema, heartbeatSchema, translateTextSchema } from "./validation.js";
import * as videoCallService from "./service.js";
import prisma from "../../config/prisma.js";
import jwt from "jsonwebtoken";
import { WebhookReceiver } from "livekit-server-sdk";
import { withGiftThumbnail } from "../../utils/giftImage.js";
import { getActiveGiftCatalogPage, GIFT_CATALOG_PAGE_SIZE } from "../../services/giftCatalog.service.js";
import { rejectNotOwner } from "../../utils/ownershipCheck.js";
import { recordLivekitEvent, webhookMode } from "../../services/livekitEvents.service.js";
import { handleLivekitNetworkEvent } from "../../services/networkNotice.service.js";
import { handleLivekitStateEvent } from "../../routes/service/liveState.js";
import { clientMessage } from "../../utils/clientError.js";

// SEC-07: LiveKit signs every webhook with the API key/secret (Authorization header).
const webhookReceiver = new WebhookReceiver(
    process.env.LIVEKIT_API_KEY || "devkey",
    process.env.LIVEKIT_API_SECRET || "secret"
);

export const initiateCall = async (req, res) => {
    try {
        const body = await initiateCallSchema.validateAsync(req.body);
        const session = await videoCallService.initiateCall({
            callerId: req.userId,
            creatorId: body.creatorId
        });
        return res.status(200).json({ success: true, message: "Call initiated", data: session });
    } catch (error) {
        return res.status(400).json({ success: false, message: clientMessage(error) });
    }
};

export const acceptCall = async (req, res) => {
    try {
        const body = await acceptCallSchema.validateAsync(req.body);
        const data = await videoCallService.acceptCall(body.sessionId, req.userId);
        return res.status(200).json({ success: true, message: "Call accepted", data });
    } catch (error) {
        return res.status(400).json({ success: false, message: clientMessage(error) });
    }
};

export const rejectCall = async (req, res) => {
    try {
        const body = await rejectCallSchema.validateAsync(req.body);
        const data = await videoCallService.rejectCall(body.sessionId, req.userId);
        return res.status(200).json({ success: true, message: "Call rejected", data });
    } catch (error) {
        return res.status(400).json({ success: false, message: clientMessage(error) });
    }
};

export const endCall = async (req, res) => {
    try {
        const body = await endCallSchema.validateAsync(req.body);
        const session = await videoCallService.endCall(body.sessionId, req.userId, body.reason);
        return res.status(200).json({ success: true, message: "Call ended", data: session });
    } catch (error) {
        return res.status(400).json({ success: false, message: clientMessage(error) });
    }
};

export const getStatus = async (req, res) => {
    try {
        const sessionId = req.params.sessionId;
        const session = await videoCallService.getCallStatus(sessionId);
        if (!session) throw new Error("Session not found");
        // SEC-10: only a participant may read a call's status (same 400 as an unknown id).
        if (
            !videoCallService.isCallParticipant(session, req.userId) &&
            rejectNotOwner("call_status", `user=${req.userId} session=${sessionId}`)
        ) {
            throw new Error("Session not found");
        }
        return res.status(200).json({ success: true, data: session });
    } catch (error) {
        return res.status(400).json({ success: false, message: clientMessage(error) });
    }
};

export const getCallSettings = async (req, res) => {
    try {
        const creatorId = req.params.creatorId;
        if (!creatorId) throw new Error("Creator ID parameter is required");
        const data = await videoCallService.getCallSettingsForCaller({
            callerId: req.userId,
            creatorId
        });
        return res.status(200).json({ success: true, data });
    } catch (error) {
        return res.status(400).json({ success: false, message: clientMessage(error) });
    }
};

export const heartbeat = async (req, res) => {
    try {
        const body = await heartbeatSchema.validateAsync(req.body);
        // SEC-10: the user comes from the token (the old `req.user.id` never existed on the JWT
        // payload, and the schema rejects a body userId), and must be in the call.
        const participants = await videoCallService.getCallParticipants(body.sessionId);
        if (
            !videoCallService.isCallParticipant(participants, req.userId) &&
            rejectNotOwner("call_heartbeat", `user=${req.userId} session=${body.sessionId}`)
        ) {
            return res.status(403).json({ success: false, message: "Not a participant of this call." });
        }
        videoCallService.recordHeartbeat(body.sessionId, req.userId);
        return res.status(200).json({ success: true, message: "Heartbeat received" });
    } catch (error) {
        return res.status(400).json({ success: false, message: clientMessage(error) });
    }
};

export const livekitWebhook = async (req, res) => {
    // SEC-07: verify LiveKit's signature over the raw body. The route mounts a raw parser; a
    // body some other parser already consumed (e.g. application/json) can't be verified.
    let event;
    try {
        if (!Buffer.isBuffer(req.body)) throw new Error("raw body required");
        event = await webhookReceiver.receive(req.body.toString("utf8"), req.get("Authorization"));
    } catch (authErr) {
        console.warn(`[LiveKit Webhook] rejected unsigned/invalid webhook: ${authErr.message}`);
        return res.status(401).send("Unauthorized");
    }
    // OBS-07 / LIVE-43: record every event (presence + counters) before anything else; never fails
    // the request, so LiveKit doesn't retry.
    await recordLivekitEvent(event).catch(() => {});
    // BE-09: host / call-partner network notices (LIVE_NETWORK_NOTICE_MODE, default log).
    handleLivekitNetworkEvent(event).catch(() => {});
    // LIVE-71: the host left LiveKit abnormally / rejoined -> live_state reconnecting / back.
    handleLivekitStateEvent(event).catch(() => {});
    try {
        if (event && event.event === 'room_finished' && event.room?.name) {
            const session = await prisma.videoCallSession.findUnique({
                where: { livekitRoom: event.room.name }
            });
            if (session && session.status === "ACTIVE") {
                // LIVE_WEBHOOK_MODE (off | log | enforce, default log): LiveKit only began posting
                // webhooks on 2026-10-21. Ending a call because its room emptied is new behaviour, so
                // it is logged first and enforced only after the logs show it matches real hang-ups.
                if (webhookMode() === "enforce") {
                    await videoCallService.endCall(session.id, session.callerId, "ROOM_FINISHED_WEBHOOK");
                } else {
                    console.log(`[LiveKit Webhook] mode=${webhookMode()} would end call ${session.id} (room_finished ${event.room.name})`);
                }
            }
        }
        return res.status(200).send("OK");
    } catch (error) {
        return res.status(400).send("Error");
    }
};

export const getTestUsers = async (req, res) => {
    try {
        const limit = req.query.limit ? parseInt(req.query.limit, 10) : 200;
        const users = await prisma.user.findMany({
            take: limit,
            orderBy: { createdAt: 'asc' }
        });

        users.sort((a, b) => {
            if (a.username === "sahil") return -1;
            if (b.username === "sahil") return 1;
            return a.username.localeCompare(b.username);
        });

        // Non-blocking background batch creation for missing video call settings (Zero DB pool lock)
        setImmediate(async () => {
            try {
                const userIds = users.map(u => u.id);
                const existingSettings = await prisma.videoCallSettings.findMany({
                    where: { userId: { in: userIds } },
                    select: { userId: true }
                });
                const existingUserIds = new Set(existingSettings.map(s => s.userId));
                const missingUserIds = userIds.filter(id => !existingUserIds.has(id));
                if (missingUserIds.length > 0) {
                    await prisma.videoCallSettings.createMany({
                        data: missingUserIds.map(id => ({
                            userId: id,
                            pricePerMin: 1800,
                            blockLv5: false,
                            blockLv10: false
                        })),
                        skipDuplicates: true
                    });
                }
            } catch (syncErr) {
                console.error("[getTestUsers Settings Sync Error]:", syncErr.message);
            }
        });

        // No placeholder fallback: test routes exist only outside production (SEC-06).
        const secret = process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET || process.env.JWT_SECRET_KEY;
        if (!secret) return res.status(500).json({ success: false, message: "JWT secret not configured" });

        const mappedUsers = users.map(u => {
            const token = jwt.sign({ userId: u.id, tokenVersion: 0 }, secret, { expiresIn: '1d' });
            return {
                id: u.id,
                publicId: u.publicId != null ? Number(u.publicId) : null,
                name: u.username || "User",
                token: token
            };
        });

        return res.status(200).json({
            success: true,
            users: mappedUsers
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: clientMessage(error) });
    }
};

export const resetActiveCalls = async (req, res) => {
    try {
        await prisma.videoCallSession.updateMany({
            where: {
                status: { in: ["RINGING", "ACTIVE"] }
            },
            data: {
                status: "ENDED",
                endedAt: new Date(),
                endReason: "TEST_RESET"
            }
        });
        return res.status(200).json({ success: true, message: "All active call sessions have been reset to ENDED." });
    } catch (error) {
        return res.status(500).json({ success: false, message: clientMessage(error) });
    }
};

export const verifyFrame = async (req, res) => {
    try {
        const { sessionId, image } = req.body;
        if (!sessionId || !image) {
            return res.status(400).json({ success: false, message: "sessionId and image fields are required." });
        }
        // SEC-10: only a participant may submit frames (a BLOCK verdict ends the call).
        const participants = await videoCallService.getCallParticipants(sessionId);
        if (
            !videoCallService.isCallParticipant(participants, req.userId) &&
            rejectNotOwner("call_verify_frame", `user=${req.userId} session=${sessionId}`)
        ) {
            return res.status(403).json({ success: false, message: "Not a participant of this call." });
        }

        const result = await videoCallService.verifyCallFrame(sessionId, image);
        return res.status(200).json({ success: true, result });
    } catch (error) {
        return res.status(500).json({ success: false, message: clientMessage(error) });
    }
};

export const sendGift = async (req, res) => {
    try {
        const { sessionId, giftId, quantity, clientTxId = null } = req.body;
        if (!sessionId || !giftId) {
            return res.status(400).json({ success: false, message: "sessionId and giftId are required." });
        }

        const giftCount = Math.max(1, parseInt(quantity || 1, 10));
        const result = await videoCallService.sendGift(sessionId, req.userId, giftId, giftCount, clientTxId);
        return res.status(200).json({
            success: true,
            message: "Gift sent successfully",
            data: {
                transactionId: result.transactionId,
                newBalance: Number(result.newBalance),
                currentLevel: result.currentLevel,
                isLevelUp: result.isLevelUp
            }
        });
    } catch (error) {
        // The debit is now synchronous, so these reach the client instead of
        // being swallowed by a background sync - map them to real statuses.
        const msg = error.message || "Failed to send gift";
        if (msg.includes("Insufficient coins")) {
            return res.status(402).json({ success: false, code: "INSUFFICIENT_COINS", message: msg });
        }
        if (msg.includes("frozen")) {
            return res.status(403).json({ success: false, code: "PERSONAL_COINS_FROZEN", message: msg });
        }
        if (error.code === "P2002") {
            return res.status(409).json({ success: false, code: "IDEM_CONFLICT", message: "Duplicate gift send (already processed)" });
        }
        if (msg.includes("not found") || msg.includes("not active") || msg.includes("inactive")) {
            return res.status(400).json({ success: false, message: msg });
        }
        return res.status(500).json({ success: false, message: msg });
    }
};

export const translateText = async (req, res) => {
    try {
        const body = await translateTextSchema.validateAsync(req.body);
        const country = body.country;
        let targetLanguage = "en";

        const mapping = await prisma.countryLanguageMapping.findFirst({
            where: {
                country: {
                    equals: country,
                    mode: "insensitive"
                }
            }
        });
        if (mapping) {
            targetLanguage = mapping.language;
        }

        const result = await videoCallService.translateText(body.text, targetLanguage);
        return res.status(200).json({
            success: true,
            data: result
        });
    } catch (error) {
        return res.status(400).json({ success: false, message: clientMessage(error) });
    }
};

export const getGifts = async (req, res) => {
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