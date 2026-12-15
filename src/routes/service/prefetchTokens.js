/**
 * LIVE-71 (B-6): viewer tokens for the lives next to the one on screen (POST /prefetch-tokens).
 * Same checks as /join minus the side effects: no viewer set, no join message. Pure with its
 * lookups injected, so it can be tested without Redis or LiveKit.
 */
export const PREFETCH_MAX_IDS = 3;

/**
 * @param {string} userId
 * @param {string[]} ids stream ids or DB ids, at most PREFETCH_MAX_IDS (duplicates dropped)
 * @param {{ getStream, isKicked, hasPassword, viewerToken }} deps
 * @returns {Promise<Array<{ id: string, streamId: string|null, token: string|null, reason?: string }>>}
 */
export const prefetchTokensService = async (userId, ids, deps) => {
    const unique = [...new Set(ids.map(String))].slice(0, PREFETCH_MAX_IDS);
    return Promise.all(unique.map(async (id) => {
        try {
            const stream = await deps.getStream(id);
            if (!stream || !stream.isLive) return { id, streamId: stream?.streamId || null, token: null, reason: 'NOT_LIVE' };
            const streamId = stream.streamId;
            // Party rooms take a seat-based token from /join; the host never needs a viewer token.
            if (stream.roomType === 'PARTY') return { id, streamId, token: null, reason: 'PARTY' };
            if (stream.userId === userId) return { id, streamId, token: null, reason: 'OWN_LIVE' };
            if ((await deps.isKicked(streamId, userId)) !== null) return { id, streamId, token: null, reason: 'KICKED' };
            if (await deps.hasPassword(streamId)) return { id, streamId, token: null, reason: 'PASSWORD' };
            return { id, streamId, token: await deps.viewerToken(streamId, userId) };
        } catch {
            return { id, streamId: null, token: null, reason: 'ERROR' };
        }
    }));
};
