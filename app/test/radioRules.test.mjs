// Unit tests for when radio carries on by itself and when Start radio leaves the playing song alone
// (src/lib/radioRules.ts). Owner's report, 2026-12-26. Run: cd app && npm test
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { continueFrom, endedAtLast, isQueueEnd, radioStart } from '../src/lib/radioRules.ts';

const q = (over = {}) => ({ ids: ['a', 'b', 'c'], uids: ['u1', 'u2', 'u3'], index: 2, playing: true, position: 10, duration: 200, repeat: 'none', source: 'An album', ...over });
const opts = (over = {}) => ({ djSource: 'DJ', triedUid: null, dormant: false, ...over });

test('radio carries on from the last song of a queue, and from a queue of one song', () => {
  assert.equal(continueFrom(q(), opts()), 'u3');
  assert.equal(continueFrom(q({ ids: ['a'], uids: ['u1'], index: 0, source: null }), opts()), 'u1');
});

test('not before the last song, not twice for the same slot, not while nothing plays', () => {
  assert.equal(continueFrom(q({ index: 1 }), opts()), null);
  assert.equal(continueFrom(q(), opts({ triedUid: 'u3' })), null);
  assert.equal(continueFrom(q({ playing: false }), opts()), null);
  assert.equal(continueFrom(q({ ids: [], uids: [], index: 0 }), opts()), null);
});

test('not with repeat on, not for the DJ, not for a queue brought back and not yet played', () => {
  assert.equal(continueFrom(q({ repeat: 'all' }), opts()), null);
  assert.equal(continueFrom(q({ repeat: 'single' }), opts()), null);
  assert.equal(continueFrom(q({ source: 'DJ' }), opts()), null);
  assert.equal(continueFrom(q(), opts({ dormant: true })), null);
});

test('after Clear in Up next the music ends with the playing song', () => {
  assert.equal(continueFrom(q(), opts({ endsAfterUid: 'u3' })), null);
  assert.equal(continueFrom(q(), opts({ endsAfterUid: 'u1' })), 'u3', 'an older Clear does not count');
});

test('Start radio on the song that is playing leaves it playing; on another song it starts that song', () => {
  assert.equal(radioStart(q({ index: 1 }), 'b', false), 'carry-on');
  assert.equal(radioStart(q({ index: 1, playing: false, position: 30 }), 'b', false), 'carry-on', 'paused part-way: stays where it is');
  assert.equal(radioStart(q({ index: 1, ids: ['a', 'BBBB-1111', 'c'] }), 'bbbb1111', false), 'carry-on', 'ids match with or without dashes');
  assert.equal(radioStart(q({ index: 1 }), 'c', false), 'restart');
  assert.equal(radioStart(q({ index: 1 }), undefined, false), 'restart', 'radio from an album or artist');
  assert.equal(radioStart(q({ ids: [], uids: [], index: 0 }), 'b', false), 'restart');
  assert.equal(radioStart(q({ index: 1 }), 'b', true), 'restart', 'a queue not loaded yet is started fresh');
});

test('Start radio on a song that has ended goes on to the next song instead of replaying it', () => {
  const ended = q({ ids: ['a'], uids: ['u1'], index: 0, playing: false, position: 200, duration: 200 });
  assert.equal(endedAtLast(ended), true);
  assert.equal(radioStart(ended, 'a', false), 'skip');
  assert.equal(endedAtLast(q({ playing: false, position: 0, duration: 0 })), false, 'nothing loaded yet');
});

test('with Keep music playing switched off in Settings, nothing is added', () => {
  assert.equal(continueFrom(q(), opts({ off: true })), null);
  assert.equal(continueFrom(q(), opts({ off: false })), 'u3');
});

test('the end of a queue: its last song just finished with repeat off', () => {
  assert.equal(isQueueEnd({ didJustFinish: true, currentIndex: 2 }, 3, 'none'), true);
  assert.equal(isQueueEnd({ didJustFinish: true, currentIndex: 0 }, 1, 'none'), true, 'a queue of one song');
  assert.equal(isQueueEnd({ didJustFinish: false, currentIndex: 2 }, 3, 'none'), false);
  assert.equal(isQueueEnd({ didJustFinish: true, currentIndex: 1 }, 3, 'none'), false, 'a song is still to come');
  assert.equal(isQueueEnd({ didJustFinish: true, currentIndex: 2 }, 3, 'all'), false);
  assert.equal(isQueueEnd({ didJustFinish: true, currentIndex: 2 }, 3, 'single'), false);
  assert.equal(isQueueEnd({ didJustFinish: true, currentIndex: 0 }, 0, 'none'), false, 'nothing queued');
});

test('an ended song counts as ended even with the clock back at 0:00 (iPhone)', () => {
  const stopped = q({ ids: ['a'], uids: ['u1'], index: 0, playing: false, position: 0, duration: 200 });
  assert.equal(endedAtLast(stopped), false, 'paused at the start is not ended');
  assert.equal(endedAtLast({ ...stopped, ended: true }), true);
  assert.equal(radioStart({ ...stopped, ended: true }, 'a', false), 'skip');
  assert.equal(endedAtLast(q({ playing: true, ended: true })), false, 'playing again');
});
