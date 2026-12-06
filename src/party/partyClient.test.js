import { test } from "node:test";
import assert from "node:assert/strict";
import { buildNumber, isPartyCapable, clientInfoFromReq, clientInfoFromSocket, bannerRoomType, partyGateOn } from "./partyClient.js";

test("build number from X-App-Version", () => {
    assert.equal(buildNumber("1.0.0+19"), 19);
    assert.equal(buildNumber("2.3.1+120 "), 120);
    assert.equal(buildNumber("1.0.0"), null);
    assert.equal(buildNumber(""), null);
    assert.equal(buildNumber(undefined), null);
});

test("capable: features=party, or build >= PARTY_MIN_APP_BUILD; unknown clients are not", () => {
    const env = {};
    assert.equal(isPartyCapable({ appVersion: "1.0.0+19", features: "" }, env), false);
    assert.equal(isPartyCapable({ appVersion: "", features: "" }, env), false);
    assert.equal(isPartyCapable({ appVersion: "1.0.0+19", features: "beauty, party" }, env), true);
    assert.equal(isPartyCapable({ features: "PARTY" }, env), true);
    assert.equal(isPartyCapable({ features: "partyx" }, env), false);
    const min = { PARTY_MIN_APP_BUILD: "25" };
    assert.equal(isPartyCapable({ appVersion: "1.0.0+24" }, min), false);
    assert.equal(isPartyCapable({ appVersion: "1.1.0+25" }, min), true);
    assert.equal(isPartyCapable({ appVersion: "1.1.0" }, min), false);
});

test("PARTY_CLIENT_GATE=off lets every client in", () => {
    assert.equal(partyGateOn({}), true);
    assert.equal(partyGateOn({ PARTY_CLIENT_GATE: "OFF" }), false);
    assert.equal(isPartyCapable({}, { PARTY_CLIENT_GATE: "off" }), true);
});

test("client info from HTTP headers and socket handshake", () => {
    assert.deepEqual(clientInfoFromReq({ headers: { "x-app-version": "1.0.0+30", "x-client-features": "party" } }), { appVersion: "1.0.0+30", features: "party" });
    assert.deepEqual(clientInfoFromReq({}), { appVersion: "", features: "" });
    assert.deepEqual(clientInfoFromSocket({ handshake: { query: { appVersion: "1.0.0+30", features: "party" }, headers: {} } }), { appVersion: "1.0.0+30", features: "party" });
    assert.deepEqual(clientInfoFromSocket({ handshake: { query: {}, headers: { "x-client-features": "party" } } }), { appVersion: "", features: "party" });
});

test("banner room type: top level or data.roomType", () => {
    assert.equal(bannerRoomType({ roomType: "PARTY" }), "PARTY");
    assert.equal(bannerRoomType({ type: "HIGH_VALUE_GIFT", data: { roomType: "party" } }), "PARTY");
    assert.equal(bannerRoomType({ roomType: null }), null);
    assert.equal(bannerRoomType({ data: { roomType: "VIDEO" } }), "VIDEO");
});
