// Unit tests for what the player does when a song won't load (src/lib/playFailures.ts).
// Run: cd app && npm test
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PlayFailures, STOP_AFTER_FAILED_SONGS } from '../src/lib/playFailures.ts';

test('paused: nothing happens, however often it fails', () => {
  const f = new PlayFailures();
  assert.equal(f.failed('a', false, true, 0), 'wait');
  assert.equal(f.failed('a', false, true, 5000), 'wait');
});

test('a song the person started is tried once more, then skipped', () => {
  const f = new PlayFailures();
  assert.equal(f.failed('a', true, true, 0), 'retry');
  assert.equal(f.failed('a', true, true, 2000), 'skip');
});

test('the same failure reported twice at once counts once', () => {
  const f = new PlayFailures();
  assert.equal(f.failed('a', true, true, 0), 'retry');
  assert.equal(f.failed('a', true, true, 300), 'ignore');
  assert.equal(f.failed('a', true, true, 2000), 'skip');
});

test('the last song of the queue failing twice stops with nothing skipped', () => {
  const f = new PlayFailures();
  assert.equal(f.failed('a', true, false, 0), 'retry');
  assert.equal(f.failed('a', true, false, 2000), 'stop');
});

test(`${STOP_AFTER_FAILED_SONGS} songs in a row failing stops instead of racing through the queue`, () => {
  const f = new PlayFailures();
  const seen = [];
  let t = 0;
  for (const uid of ['a', 'b', 'c', 'd']) {
    for (let i = 0; i < 2; i++) {
      const action = f.failed(uid, true, true, (t += 2000));
      seen.push(action);
      if (action === 'stop') break;
    }
    if (seen.at(-1) === 'stop') break;
  }
  assert.deepEqual(seen, ['retry', 'skip', 'retry', 'skip', 'retry', 'stop']);
});

test('a song playing fine in between means one bad file, not a dead connection', () => {
  const f = new PlayFailures();
  let t = 0;
  for (const uid of ['a', 'b']) {
    assert.equal(f.failed(uid, true, true, (t += 2000)), 'retry');
    assert.equal(f.failed(uid, true, true, (t += 2000)), 'skip');
  }
  f.playedFine();
  assert.equal(f.failed('c', true, true, (t += 2000)), 'retry');
  assert.equal(f.failed('c', true, true, (t += 2000)), 'skip');
});

test('after stopping, the next Play gives every song its retry again', () => {
  const f = new PlayFailures();
  f.failed('a', true, false, 0);
  assert.equal(f.failed('a', true, false, 2000), 'stop');
  assert.equal(f.failed('a', true, false, 10_000), 'retry');
});

test('a song that failed while paused is skipped on its first failure after Play', () => {
  const f = new PlayFailures();
  assert.equal(f.failed('a', false, true, 0), 'wait');
  assert.equal(f.failed('a', true, true, 10_000), 'skip');
});
