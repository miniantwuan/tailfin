// Unit tests for where music starts on a Cast device and when the TV's position is believed
// (src/lib/castRules.ts). Owner's report, 2026-12-26. Run: cd app && npm test
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { castStartAt, trustTvPosition, tvDroppedLoad } from '../src/lib/castRules.ts';

test('a song in the middle moves to the TV where the phone was', () => {
  assert.deepEqual(castStartAt(42.5, 161, true), { next: false, startTime: 42.5 });
  assert.deepEqual(castStartAt(150, 161, false), { next: false, startTime: 150 });
});

test('a song at its end moves on to the next one from the start', () => {
  assert.deepEqual(castStartAt(161, 161, true), { next: true, startTime: 0 });
  assert.deepEqual(castStartAt(159, 161, true), { next: true, startTime: 0 });
  assert.deepEqual(castStartAt(170, 161, true), { next: true, startTime: 0 });
});

test('the last song at its end starts again, never at its end', () => {
  assert.deepEqual(castStartAt(161, 161, false), { next: false, startTime: 0 });
});

test('an unknown length or a bad position never skips a song', () => {
  assert.deepEqual(castStartAt(50, 0, true), { next: false, startTime: 50 });
  assert.deepEqual(castStartAt(Number.NaN, 161, true), { next: false, startTime: 0 });
  assert.deepEqual(castStartAt(-1, 161, true), { next: false, startTime: 0 });
});

test("the TV's position near the load's start is believed at once", () => {
  assert.equal(trustTvPosition(101, 100, 0), true);
  assert.equal(trustTvPosition(0, 0, 0), true);
});

test('a far-off position waits, then is believed once the TV has played the load a while', () => {
  assert.equal(trustTvPosition(2, 160, 0), false);
  assert.equal(trustTvPosition(2, 160, 3_000), false);
  assert.equal(trustTvPosition(5, 160, 4_000), true);
});

test('a TV that shows no media just after taking a load has not dropped it yet', () => {
  assert.equal(tvDroppedLoad(false, 200), false);
  assert.equal(tvDroppedLoad(false, 7_999), false);
});

test('an error counts at once, and no media still counts after the TV has had its time', () => {
  assert.equal(tvDroppedLoad(true, 200), true);
  assert.equal(tvDroppedLoad(false, 8_000), true);
});

// ---------- Next episode while casting (owner's Shield, 2026-12-27) ----------

test('an episode that ends on the TV is followed by the next one when episodes play automatically', async () => {
  const { movesOnAfterCast } = await import('../src/lib/castRules.ts');
  assert.equal(movesOnAfterCast({ hasNext: true, autoplay: true, tvMovedOn: false }), true);
});

test('the phone follows a TV that moved on by itself, whatever the phone setting says', async () => {
  const { movesOnAfterCast } = await import('../src/lib/castRules.ts');
  assert.equal(movesOnAfterCast({ hasNext: true, autoplay: false, tvMovedOn: true }), true);
});

test('with the setting off and the TV not moving on, the end is the end; so is a last episode', async () => {
  const { movesOnAfterCast } = await import('../src/lib/castRules.ts');
  assert.equal(movesOnAfterCast({ hasNext: true, autoplay: false, tvMovedOn: false }), false);
  assert.equal(movesOnAfterCast({ hasNext: false, autoplay: true, tvMovedOn: true }), false);
});

test("the TV's moved-on note only counts for its own play session, and only for a short while", async () => {
  const { tvMovedOnFor, TV_MOVED_ON_MS } = await import('../src/lib/castRules.ts');
  const note = { session: 'a', at: 1000 };
  assert.equal(tvMovedOnFor(note, 'a', 2000), true);
  assert.equal(tvMovedOnFor(note, 'b', 2000), false);
  assert.equal(tvMovedOnFor(note, 'a', 1000 + TV_MOVED_ON_MS + 1), false);
  assert.equal(tvMovedOnFor(null, 'a', 2000), false);
  assert.equal(tvMovedOnFor(note, '', 2000), false);
});

// ---------- What the TV's status and the TV app's own word mean for our video (2026-12-28) ----------

test("a status that names our play session is ours; another session's is taken", async () => {
  const { tvStatusFor } = await import('../src/lib/castRules.ts');
  assert.equal(tvStatusFor('a', { playerState: 'idle', playSessionId: 'a' }), 'ours');
  assert.equal(tvStatusFor('a', { playerState: 'playing', playSessionId: 'b' }), 'taken');
  assert.equal(tvStatusFor('a', { playerState: 'playing' }), 'taken');
});

test('idle with no media at all is gone, not taken: what an iPhone sees when an episode ends in the TV app', async () => {
  const { tvStatusFor } = await import('../src/lib/castRules.ts');
  assert.equal(tvStatusFor('a', { playerState: 'idle' }), 'gone');
  assert.equal(tvStatusFor('a', { playerState: null }), 'gone');
});

test("the TV app's word counts only for our play session", async () => {
  const { tvWordFor } = await import('../src/lib/castRules.ts');
  assert.equal(tvWordFor('a', { type: 'video.next', session: 'a', next: 'x' }), 'next');
  assert.equal(tvWordFor('a', { type: 'video.end', session: 'a', reason: 'finished' }), 'finished');
  assert.equal(tvWordFor('a', { type: 'video.end', session: 'a', reason: 'stopped' }), 'stopped');
  assert.equal(tvWordFor('a', { type: 'video.next', session: 'b' }), null);
  assert.equal(tvWordFor('a', { type: 'video.end', session: 'a', reason: 'whatever' }), null);
  assert.equal(tvWordFor('a', { type: 'music.state', session: 'a' }), null);
  assert.equal(tvWordFor('', { type: 'video.next', session: '' }), null);
});

// ---------- The phone was asleep while the TV moved on by itself (2026-12-28) ----------

test('the TV still plays our cast: same', async () => {
  const { tvNowFor } = await import('../src/lib/castRules.ts');
  assert.equal(tvNowFor({ session: 'a', itemId: 'e1' }, { type: 'video.now', item: 'e1', position: 20, paused: false, session: 'a', from: 'a' }), 'same');
});

test('the TV plays a later episode that came from our cast: follow it at its moment, paused if it is', async () => {
  const { tvNowFor } = await import('../src/lib/castRules.ts');
  assert.deepEqual(tvNowFor({ session: 'a', itemId: 'e1' }, { type: 'video.now', item: 'e3', position: 640.4, paused: true, session: null, from: 'a' }), { item: 'e3', position: 640.4, paused: true });
  assert.deepEqual(tvNowFor({ session: 'a', itemId: 'e1' }, { type: 'video.now', item: 'e2', position: -3, paused: false, session: null, from: 'a' }), { item: 'e2', position: 0, paused: false });
});

test('a phone never takes over a video that did not come from its own cast, and nothing playing is none', async () => {
  const { tvNowFor } = await import('../src/lib/castRules.ts');
  assert.equal(tvNowFor({ session: 'a', itemId: 'e1' }, { type: 'video.now', item: 'm5', position: 100, paused: false, session: null, from: null }), 'none');
  assert.equal(tvNowFor({ session: 'a', itemId: 'e1' }, { type: 'video.now', item: 'e2', position: 5, paused: false, session: 'b', from: 'b' }), 'none');
  assert.equal(tvNowFor({ session: 'a', itemId: 'e1' }, { type: 'video.now', item: null }), 'none');
  assert.equal(tvNowFor({ session: 'a', itemId: 'e1' }, { type: 'video.next', session: 'a' }), null);
});
