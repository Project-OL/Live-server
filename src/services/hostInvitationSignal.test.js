import { test } from "node:test";
import assert from "node:assert/strict";
import { signRequest } from "./ledgerClient.js";
import { postStreamEnded, notifyStreamEnded } from "./hostInvitationSignal.js";

const SECRET = "test-internal-ledger-secret-at-least-32-chars";
process.env.INTERNAL_LEDGER_HMAC_SECRET = SECRET;
process.env.LIVE_LEDGER_BASE_URL = "http://ledger.test/";

const res = (status) => ({ status, ok: status >= 200 && status < 300 });

test("posts a signed stream-ended call to the internal listener", async () => {
    const seen = [];
    const status = await postStreamEnded("u-1", "s-1", {
        fetchImpl: async (url, init) => {
            seen.push({ url, init });
            return res(200);
        }
    });
    assert.equal(status, 200);
    assert.equal(seen.length, 1);
    const { url, init } = seen[0];
    assert.equal(url, "http://ledger.test/internal/v1/host-invitation/stream-ended");
    assert.deepEqual(JSON.parse(init.body), { userId: "u-1", streamId: "s-1" });
    const ts = init.headers["x-ol-timestamp"];
    assert.equal(
        init.headers["x-ol-signature"],
        signRequest(SECRET, { timestamp: ts, method: "POST", path: "/internal/v1/host-invitation/stream-ended", body: init.body })
    );
});

test("retries network errors and 5xx, then gives up without throwing", async () => {
    let n = 0;
    const status = await postStreamEnded("u-1", null, {
        fetchImpl: async () => {
            n += 1;
            if (n === 1) throw new Error("socket hang up");
            return res(503);
        }
    });
    assert.equal(n, 3);
    assert.equal(status, 503);
});

test("does not retry a 4xx (e.g. an older ol-node-rest without the route)", async () => {
    let n = 0;
    const status = await postStreamEnded("u-1", "s", { fetchImpl: async () => { n += 1; return res(404); } });
    assert.equal(n, 1);
    assert.equal(status, 404);
});

test("notifyStreamEnded is fire-and-forget: returns synchronously and never throws", async () => {
    const out = notifyStreamEnded("u-1", "s", { fetchImpl: async () => { throw new Error("down"); } });
    assert.equal(out, undefined);
    assert.equal(notifyStreamEnded(null, "s"), undefined);
});
