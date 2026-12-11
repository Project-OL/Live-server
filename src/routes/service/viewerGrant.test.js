import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccessToken } from 'livekit-server-sdk';
import { viewerGrant } from './viewerGrant.js';

/** Sign the grant like generateStreamViewerToken does and read back what LiveKit will see. */
const videoClaim = async (grant) => {
    const at = new AccessToken('test-key', 'test-secret-test-secret-test-secret', { identity: 'viewer-1' });
    at.addGrant(grant);
    const jwt = await at.toJwt();
    return JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()).video;
};

const withEnv = async (v, fn) => {
    const old = process.env.LIVE_VIEWER_MIC_ONLY;
    if (v === undefined) delete process.env.LIVE_VIEWER_MIC_ONLY;
    else process.env.LIVE_VIEWER_MIC_ONLY = v;
    try { return await fn(); } finally {
        if (old === undefined) delete process.env.LIVE_VIEWER_MIC_ONLY;
        else process.env.LIVE_VIEWER_MIC_ONLY = old;
    }
};

test('viewer may publish the microphone only (no camera, no screen share)', async () => {
    await withEnv(undefined, async () => {
        const v = await videoClaim(viewerGrant('room-1'));
        assert.equal(v.room, 'room-1');
        assert.equal(v.roomJoin, true);
        assert.equal(v.canSubscribe, true);
        assert.equal(v.canPublish, true);
        assert.deepEqual(v.canPublishSources, ['microphone']);
        assert.equal(v.canPublishData, undefined, 'data publishing keeps the LiveKit default (allowed)');
    });
});

test('audio-muted viewer publishes nothing, as before', async () => {
    const v = await videoClaim(viewerGrant('room-1', { audioMuted: true }));
    assert.equal(v.canPublish, false);
    assert.equal(v.canPublishSources, undefined);
});

test('LIVE_VIEWER_MIC_ONLY=off restores the old grant (any source)', async () => {
    await withEnv('OFF ', async () => {
        const v = await videoClaim(viewerGrant('room-1'));
        assert.equal(v.canPublish, true);
        assert.equal(v.canPublishSources, undefined);
    });
    await withEnv('on', async () => {
        assert.deepEqual((await videoClaim(viewerGrant('room-1'))).canPublishSources, ['microphone']);
    });
});
