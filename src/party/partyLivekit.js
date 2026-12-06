import { AccessToken, TrackSource } from 'livekit-server-sdk';
import { livekitRoomService } from '../routes/service/livekitPresence.js';

/**
 * LiveKit side of party rooms: the server, not the app, decides who may talk.
 *
 *   listener  canPublish false, hidden true. Hidden participants are left out of everyone's
 *             participant list, so thousands of listeners don't cost O(N²) participant updates.
 *   speaker   microphone only (canPublishSources [MICROPHONE]), visible. Granted when seated, taken
 *             away on leave/remove/kick and while host-muted (LiveKit then unpublishes the track).
 *   host      microphone only (audio rooms have no camera), visible.
 *
 * Tokens carry the state at join time; updateParticipant changes it live. A failed update is
 * repaired by the reconciler (partyService.reconcile).
 */
const apiKey = process.env.LIVEKIT_API_KEY || 'devkey';
const apiSecret = process.env.LIVEKIT_API_SECRET || 'secret';

export const SPEAKER_PERMISSION = Object.freeze({
    canSubscribe: true,
    canPublish: true,
    canPublishData: true,
    canPublishSources: [TrackSource.MICROPHONE],
    hidden: false,
});

export const LISTENER_PERMISSION = Object.freeze({
    canSubscribe: true,
    canPublish: false,
    canPublishData: true,
    canPublishSources: [],
    hidden: true,
});

/** @param {'HOST'|'SPEAKER'|'LISTENER'} role */
export const generatePartyToken = async (roomName, userId, role) => {
    const at = new AccessToken(apiKey, apiSecret, { identity: userId });
    const speaks = role === 'HOST' || role === 'SPEAKER';
    at.addGrant({
        roomJoin: true,
        room: roomName,
        canSubscribe: true,
        canPublish: speaks,
        canPublishData: true,
        ...(speaks ? { canPublishSources: [TrackSource.MICROPHONE] } : {}),
        hidden: !speaks,
    });
    return at.toJwt();
};

const notConnected = (err) => /not found|404|does not exist/i.test(String(err?.message || err));

/**
 * Set a participant's permission. Returns 'ok' | 'absent' (not in the room yet: their next token
 * carries the right role) | 'error'.
 */
export const setPartyPermission = async (roomName, userId, speaker, svc = livekitRoomService) => {
    try {
        await svc.updateParticipant(roomName, userId, {
            permission: speaker ? SPEAKER_PERMISSION : LISTENER_PERMISSION,
        });
        return 'ok';
    } catch (err) {
        if (notConnected(err)) return 'absent';
        console.warn(`[Party] LiveKit permission update failed for ${userId} in ${roomName}: ${err.message}`);
        return 'error';
    }
};

/** identity -> { canPublish, hidden, micPublished, micMuted } for a room (reconciler). Null if LiveKit fails. */
export const listPartyParticipants = async (roomName, svc = livekitRoomService) => {
    try {
        const list = await svc.listParticipants(roomName);
        const out = new Map();
        for (const p of list) {
            const mic = (p.tracks || []).find((t) => t.source === TrackSource.MICROPHONE || t.source === 'MICROPHONE');
            out.set(p.identity, {
                canPublish: Boolean(p.permission?.canPublish),
                hidden: Boolean(p.permission?.hidden),
                micPublished: Boolean(mic),
                micMuted: mic ? Boolean(mic.muted) : null,
            });
        }
        return out;
    } catch (err) {
        console.warn(`[Party] LiveKit listParticipants failed for ${roomName}: ${err.message}`);
        return null;
    }
};
