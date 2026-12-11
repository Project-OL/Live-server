import test from 'node:test';
import assert from 'node:assert/strict';
import { leaveIsForCurrentStream } from './streamSocketState.js';

test('a leave for the current live clears it', () => {
    assert.equal(leaveIsForCurrentStream('s1', 's1'), true);
});

test('a late leave for the previous live does not clear the new one', () => {
    assert.equal(leaveIsForCurrentStream('s2', 's1'), false);
});

test('a socket in no live: the leave clears as before', () => {
    assert.equal(leaveIsForCurrentStream(undefined, 's1'), true);
    assert.equal(leaveIsForCurrentStream(null, 's1'), true);
    assert.equal(leaveIsForCurrentStream('', 's1'), true);
});

test('ids compare as strings (numeric ids from older clients)', () => {
    assert.equal(leaveIsForCurrentStream('123', 123), true);
    assert.equal(leaveIsForCurrentStream(123, '124'), false);
});
