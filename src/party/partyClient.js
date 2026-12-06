/**
 * Which app builds can show party rooms (phase 5 release gate).
 *
 * The shipped app has no party screen: opening a party from a banner, a profile "LIVE" ring, search or a deep
 * link would put it in a black "video" room. So joins and party banners only go to party-capable clients:
 *   - the client says so: header `X-Client-Features: party` (socket query `features=party`), or
 *   - ops set PARTY_MIN_APP_BUILD and the client's `X-App-Version` (`1.2.3+45`, socket query `appVersion`)
 *     has a build number >= it.
 * PARTY_CLIENT_GATE=off turns the gate off (every client counts as capable).
 */
export const PARTY_FEATURE = 'party';
export const APP_UPDATE_REQUIRED = 'APP_UPDATE_REQUIRED';
export const APP_UPDATE_MESSAGE = 'Please update the app to join party rooms.';

const first = (v) => (Array.isArray(v) ? v[0] : v);

export function clientInfoFromReq(req) {
    const h = req?.headers || {};
    return { appVersion: String(first(h['x-app-version']) || ''), features: String(first(h['x-client-features']) || '') };
}

export function clientInfoFromSocket(socket) {
    const q = socket?.handshake?.query || {};
    const h = socket?.handshake?.headers || {};
    return {
        appVersion: String(first(q.appVersion) || first(h['x-app-version']) || ''),
        features: String(first(q.features) || first(h['x-client-features']) || ''),
    };
}

/** `1.0.0+19` → 19; no `+build` → null. */
export function buildNumber(appVersion) {
    const m = /\+(\d+)\s*$/.exec(String(appVersion || ''));
    return m ? Number(m[1]) : null;
}

export function partyGateOn(env = process.env) {
    return String(env.PARTY_CLIENT_GATE ?? 'on').trim().toLowerCase() !== 'off';
}

export function isPartyCapable(info, env = process.env) {
    if (!partyGateOn(env)) return true;
    const features = String(info?.features || '').toLowerCase().split(/[\s,;]+/);
    if (features.includes(PARTY_FEATURE)) return true;
    const min = Number(env.PARTY_MIN_APP_BUILD || 0);
    if (min > 0) {
        const build = buildNumber(info?.appVersion);
        return build !== null && build >= min;
    }
    return false;
}

/** Room type a global banner payload points at (top level or `data.roomType`). */
export function bannerRoomType(payload) {
    return String(payload?.roomType ?? payload?.data?.roomType ?? '').toUpperCase() || null;
}
