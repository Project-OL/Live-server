import { TrackSource } from 'livekit-server-sdk';

/**
 * LiveKit grant for a viewer of a video live (not party rooms: src/party/partyLivekit.js).
 *
 * A viewer may publish only a microphone (mic seats). Without this limit a viewer's app could
 * publish a camera into the host's live, and the current app then shows it as the host's video
 * or a black screen to every other viewer. Known path (ol_app 43638ba): a viewer calls the host
 * from inside the live; while it rings the app is still in the live room, and the camera button
 * on the outgoing-call screen (toggleMuteCam) turns the camera on in the live room. With this
 * grant LiveKit refuses that publish; the call itself uses its own room and token.
 *
 * LIVE_VIEWER_MIC_ONLY=off restores the old grant (any source), as a rollback.
 * A user under the LIVE_AUDIO_MUTE restriction can't publish anything, as before.
 */
export const viewerMicOnly = () => String(process.env.LIVE_VIEWER_MIC_ONLY ?? '').trim().toLowerCase() !== 'off';

export const viewerGrant = (roomName, { audioMuted = false } = {}) => ({
    roomJoin: true,
    room: roomName,
    canPublish: !audioMuted,
    canSubscribe: true,
    ...(!audioMuted && viewerMicOnly() ? { canPublishSources: [TrackSource.MICROPHONE] } : {}),
});
