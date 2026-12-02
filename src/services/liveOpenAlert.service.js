/**
 * Live room opening alerts: tell ol-node-rest a host just went live, so it can push
 * "X is live now" to the host's followers (and per-creator "Live broadcast reminder"
 * subscribers) who have the "Live room opening alerts" switch on.
 *
 * ol-node-rest owns the audience, the switch, the 30 s still-live check, the per-host
 * cooldown and the FCM fan-out (POST /api/v1/webhooks/live/stream-started → live-open-alert
 * job). This side only reports the go-live. Best-effort: it never throws and never delays
 * or fails go-live.
 */

const TIMEOUT_MS = 5000;

/**
 * @returns {Promise<boolean>} true when ol-node-rest accepted it (tests await this; go-live doesn't).
 */
export async function notifyStreamStarted(hostUserId, streamId, { fetchImpl = fetch, env = process.env } = {}) {
    const baseUrl = env.OL_NODE_REST_BASE_URL;
    const secret = env.LIVE_WEBHOOK_SECRET;
    if (!baseUrl || !secret || !hostUserId || !streamId) return false;
    try {
        const res = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/api/v1/webhooks/live/stream-started`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Live-Webhook-Secret': secret },
            body: JSON.stringify({ hostUserId, streamId }),
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!res.ok) {
            console.warn(`[live-open-alert] stream-started webhook returned ${res.status} for stream ${streamId}`);
            return false;
        }
        return true;
    } catch (err) {
        console.warn(`[live-open-alert] stream-started webhook failed for stream ${streamId}:`, err?.message);
        return false;
    }
}
