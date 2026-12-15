import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.IS_TEST = process.env.IS_TEST || '1';
const { cfgGet, cfgMs, cfgMode, cfgJson, _resetCfgCache } = await import('./liveCfg.js');

const fakeRedis = (vals = {}) => {
    let reads = 0;
    return {
        isOpen: true,
        vals,
        get reads() { return reads; },
        async get(k) { reads += 1; return vals[k] ?? null; },
    };
};

beforeEach(() => {
    _resetCfgCache();
    delete process.env.TEST_CFG_MS;
    delete process.env.TEST_CFG_MODE;
});

test('cfgGet reads Redis at most every 10 s and keeps the last value on errors', async () => {
    const r = fakeRedis({ k: 'a' });
    assert.equal(await cfgGet('k', { redis: r, now: 0 }), 'a');
    r.vals.k = 'b';
    assert.equal(await cfgGet('k', { redis: r, now: 9000 }), 'a');
    assert.equal(r.reads, 1);
    assert.equal(await cfgGet('k', { redis: r, now: 10_000 }), 'b');
    const broken = { isOpen: true, async get() { throw new Error('down'); } };
    assert.equal(await cfgGet('k', { redis: broken, now: 30_000 }), 'b');
});

test('cfgMs: Redis, then env, then default, clamped', async () => {
    const r = fakeRedis();
    const lim = { min: 60_000, max: 600_000 };
    assert.equal(await cfgMs('ms', 'TEST_CFG_MS', 120_000, lim, { redis: r, now: 0 }), 120_000);
    process.env.TEST_CFG_MS = '300000';
    _resetCfgCache();
    assert.equal(await cfgMs('ms', 'TEST_CFG_MS', 120_000, lim, { redis: r, now: 0 }), 300_000);
    r.vals.ms = '5000';
    _resetCfgCache();
    assert.equal(await cfgMs('ms', 'TEST_CFG_MS', 120_000, lim, { redis: r, now: 0 }), 60_000, 'clamped up');
    r.vals.ms = 'junk';
    _resetCfgCache();
    assert.equal(await cfgMs('ms', 'TEST_CFG_MS', 120_000, lim, { redis: r, now: 0 }), 300_000, 'bad Redis value falls back to env');
});

test('cfgMode and cfgJson', async () => {
    const r = fakeRedis({ j: '{"a":1}', bad: '[1]', m: 'LOG' });
    assert.equal(await cfgMode('m', 'TEST_CFG_MODE', 'enforce', { redis: r, now: 0 }), 'log');
    assert.equal(await cfgMode('none', 'TEST_CFG_MODE', 'enforce', { redis: r, now: 0 }), 'enforce');
    process.env.TEST_CFG_MODE = 'off';
    assert.equal(await cfgMode('none2', 'TEST_CFG_MODE', 'enforce', { redis: r, now: 0 }), 'off');
    assert.deepEqual(await cfgJson('j', { redis: r, now: 0 }), { a: 1 });
    assert.equal(await cfgJson('bad', { redis: r, now: 0 }), null);
});
