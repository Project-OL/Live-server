import crypto from 'crypto';
import { clientMessage } from '../utils/clientError.js';

/**
 * Party "send to several seats" gifts: POST /:id/send-gift with `targetUserIds[]`.
 *
 * One normal stream gift (one ledger operation) per receiver, sent in order. Each has its own
 * idempotency key `gift-stream:<sender>:<clientTxId>:<receiver>`, so a client retry of the same
 * request never charges a receiver twice. The loop stops at the first INSUFFICIENT_COINS /
 * PERSONAL_COINS_FROZEN (later receivers can't succeed either); other per-receiver failures
 * are reported and the loop continues. Lucky gifts stay single-target (their pool math is per send).
 */
export const MAX_GIFT_TARGETS = 11;
const ID_MAX = 64;
const STOP_CODES = new Set(['INSUFFICIENT_COINS', 'PERSONAL_COINS_FROZEN']);

/** Checks `targetUserIds` against the room: 1..11 distinct seated users, not the sender. */
export const validateGiftTargets = (targetUserIds, { senderId, seated }) => {
    if (!Array.isArray(targetUserIds) || targetUserIds.length === 0) return { ok: false, code: 'INVALID_TARGETS' };
    if (targetUserIds.length > MAX_GIFT_TARGETS) return { ok: false, code: 'TOO_MANY_TARGETS' };
    const ids = targetUserIds.map((t) => (typeof t === 'string' || typeof t === 'number' ? String(t) : ''));
    if (ids.some((t) => !t || t.length > ID_MAX)) return { ok: false, code: 'INVALID_TARGETS' };
    if (new Set(ids).size !== ids.length) return { ok: false, code: 'DUPLICATE_TARGETS' };
    if (ids.includes(String(senderId))) return { ok: false, code: 'SELF_TARGET' };
    if (!seated) return { ok: false, code: 'NOT_PARTY' };
    const on = new Set(seated.map(String));
    const off = ids.filter((t) => !on.has(t));
    if (off.length) return { ok: false, code: 'TARGET_NOT_SEATED', targets: off };
    return { ok: true, targets: ids };
};

/**
 * Per-receiver client id. The ledger key columns are VARCHAR(200): "gift-stream:" + sender (36) +
 * ":" + this + "-point" must fit, so long client ids are hashed down first.
 */
export const perTargetClientTxId = (clientTxId, target) => {
    const base = clientTxId.length <= 64 ? clientTxId : crypto.createHash('sha256').update(clientTxId).digest('hex').slice(0, 40);
    return `${base}:${target}`;
};

/** Error → { status, code, message } (same mapping as the single-target route). */
export const classifyGiftError = (error) => {
    const msg = error?.message || 'Failed to send gift';
    if (msg.includes('Insufficient coin')) return { status: 402, code: 'INSUFFICIENT_COINS', message: msg };
    if (msg.includes('frozen')) return { status: 403, code: 'PERSONAL_COINS_FROZEN', message: msg };
    if (error?.code === 'P2002') return { status: 409, code: 'IDEM_CONFLICT', message: 'Duplicate gift send (already processed)' };
    // Same 400 as before; only an internal failure's text (DB/network) is swapped for a generic one.
    return { status: 400, code: null, message: clientMessage(error, 'Failed to send gift') };
};

/**
 * Sends to each target in order with `sendOne(target, clientTxId)` → result, then `afterOne(result)`.
 * Returns { results: [{ targetUserId, success, code?, message?, result? }], stopped }.
 */
export const sendGiftToTargets = async ({ targets, clientTxId, sendOne, afterOne = async () => { }, log = console }) => {
    const base = clientTxId || crypto.randomUUID();
    const results = [];
    let stopped = false;
    for (const target of targets) {
        if (stopped) {
            results.push({ targetUserId: target, success: false, code: 'NOT_SENT' });
            continue;
        }
        try {
            const result = await sendOne(target, perTargetClientTxId(base, target));
            results.push({ targetUserId: target, success: true, result });
            await afterOne(result).catch((err) => log.error?.(`[PartyGift] effects failed for ${target}: ${err.message}`));
        } catch (error) {
            const e = classifyGiftError(error);
            results.push({ targetUserId: target, success: false, code: e.code, message: e.message, status: e.status });
            if (STOP_CODES.has(e.code)) stopped = true;
        }
    }
    return { results, stopped };
};
