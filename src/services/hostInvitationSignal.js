/**
 * Host Invitation Bonus: tell ol-node-rest that a host's live stream just ended, so an invited
 * host's live-hour tasks are re-evaluated within ~30 s (their inviter is paid automatically).
 *
 * POST {LIVE_LEDGER_BASE_URL}/internal/v1/host-invitation/stream-ended  { userId, streamId }
 * Same internal listener + HMAC scheme as the ledger API (ledgerClient.js).
 *
 * Contract with the stream-end flow: fire-and-forget. `notifyStreamEnded` returns immediately,
 * never throws and never delays ending a stream. A lost call is harmless: ol-node-rest's daily
 * sweep re-evaluates every active invitation. Non-invited hosts cost ol-node-rest one Redis read.
 * Docs (ol-node-rest): docs/flow-md/host-invitation-flow.md
 */
import { signRequest } from "./ledgerClient.js";

const PATH = "/internal/v1/host-invitation/stream-ended";
const ATTEMPT_TIMEOUT_MS = 3000;
const RETRY_DELAYS_MS = [500, 2000];
const RETRY_STATUS = new Set([502, 503, 504]);

const secret = () => process.env.INTERNAL_LEDGER_HMAC_SECRET || "";
const baseUrl = () => (process.env.LIVE_LEDGER_BASE_URL || "http://127.0.0.1:3101").replace(/\/+$/, "");

/** One signed POST with retries. Resolves to the final HTTP status, or null on a transport failure. */
export const postStreamEnded = async (userId, streamId, { fetchImpl = fetch } = {}) => {
    const body = JSON.stringify({ userId, ...(streamId ? { streamId: String(streamId).slice(0, 255) } : {}) });
    let lastStatus = null;
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
        if (attempt > 0) await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt - 1]));
        const timestamp = String(Date.now());
        try {
            const res = await fetchImpl(`${baseUrl()}${PATH}`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-ol-timestamp": timestamp,
                    "x-ol-signature": signRequest(secret(), { timestamp, method: "POST", path: PATH, body })
                },
                body,
                keepalive: true,
                signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS)
            });
            lastStatus = res.status;
            if (res.status === 500 || RETRY_STATUS.has(res.status)) continue;
            return res.status;
        } catch {
            lastStatus = null;
        }
    }
    return lastStatus;
};

/** Fire-and-forget hook for the stream-end paths. */
export const notifyStreamEnded = (userId, streamId, opts = {}) => {
    if (!userId) return;
    postStreamEnded(userId, streamId, opts)
        .then((status) => {
            if (status !== 200) {
                console.warn(`[HostInvitation] stream-ended signal not accepted (status=${status}) userId=${userId}; the daily sweep will catch up`);
            }
        })
        .catch(() => {});
};
