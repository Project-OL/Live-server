import { client as redisClient } from '../../config/redis.js';

/**
 * Mic-seat invites (party plan, Phase 0).
 *
 * `accept_sheet_invite` used to seat whoever sent it, so any viewer could put themselves on a mic
 * seat without an invite or an approved request. Now an accept is honoured only when:
 *   - the host/admin sent this user an invite (stored by `invite_to_sheet`, used once), or
 *   - the user is already seated: ol_app emits `accept_sheet_invite` right after
 *     `sheet_request_accepted` (approved request, or direct join when mic review is off), when the
 *     server has already seated them. That accept must not rewrite the seat: rewriting it reset
 *     `isMuted`/`mutedByHost`, which let a host-muted user unmute themselves.
 *
 * Redis: `stream:sheet_invite:<streamId>:<userId>` STRING inviterId, EX SHEET_INVITE_TTL_SEC.
 */
export const SHEET_INVITE_TTL_SEC = 300;
export const sheetInviteKey = (streamId, userId) => `stream:sheet_invite:${streamId}:${userId}`;
const sheetKey = (streamId) => `stream:sheet:${streamId}`;

export const recordSheetInvite = async ({ streamId, userId, inviterId }, redis = redisClient) => {
    if (!streamId || !userId || !redis?.isOpen) return false;
    await redis.set(sheetInviteKey(streamId, userId), String(inviterId || '1'), { EX: SHEET_INVITE_TTL_SEC });
    return true;
};

export const clearSheetInvite = async ({ streamId, userId }, redis = redisClient) => {
    if (!streamId || !userId || !redis?.isOpen) return;
    await redis.del(sheetInviteKey(streamId, userId));
};

/**
 * What to do with an `accept_sheet_invite`.
 * @returns {Promise<{action: 'ALREADY_SEATED', seat: object|null} | {action: 'SEAT', inviterId: string} | {action: 'REJECT'}>}
 */
export const resolveSheetInviteAccept = async ({ streamId, userId }, redis = redisClient) => {
    if (!streamId || !userId || !redis?.isOpen) return { action: 'REJECT' };

    const raw = await redis.hGet(sheetKey(streamId), userId);
    if (raw) {
        let seat = null;
        try {
            seat = JSON.parse(raw);
        } catch {
            /* keep null */
        }
        return { action: 'ALREADY_SEATED', seat };
    }

    // Read and delete in one MULTI: two accepts racing can't both use the same invite.
    const key = sheetInviteKey(streamId, userId);
    const [inviterId] = await redis.multi().get(key).del(key).exec();
    return inviterId ? { action: 'SEAT', inviterId: String(inviterId) } : { action: 'REJECT' };
};
