// Unit tests for music cast into the TV app: the messages between the phone and the TV, and how the
// TV's report becomes the Cast status the phone follows (src/lib/castMusicRules.ts). Owner's decision,
// 2026-12-26. Run: cd app && npm test
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readToTv, readTvMusicState, statusFromTv, tvMusicState } from '../src/lib/castMusicRules.ts';

const view = (over = {}) => ({ uid: 'p1', hasSong: true, playing: true, buffering: false, position: 12, duration: 200, last: false, repeat: 'none', ...over });
const given = [
  { itemId: 7, uid: 'p1', customData: { kind: 'twuanflix-music', uid: 'p1', itemId: 'a' } },
  { itemId: 8, uid: 'p2', customData: { kind: 'twuanflix-music', uid: 'p2', itemId: 'b' } },
];

test('the TV takes a queue only when it is whole: songs with ids, and a start inside it', () => {
  assert.deepEqual(readToTv({ type: 'music.load', items: [{ uid: 'p1', id: 'a' }, { uid: 'p2', id: 'b' }], index: 1, position: 30, autoplay: false, repeat: 'single' }), {
    type: 'music.load',
    items: [{ uid: 'p1', id: 'a' }, { uid: 'p2', id: 'b' }],
    index: 1,
    position: 30,
    autoplay: false,
    repeat: 'single',
  });
  assert.equal(readToTv({ type: 'music.load', items: [], index: 0 }), null);
  assert.equal(readToTv({ type: 'music.load', items: [{ uid: 'p1', id: 'a' }], index: 1 }), null);
  assert.equal(readToTv({ type: 'music.load', items: [{ uid: 'p1', id: 'a' }], index: -1 }), null);
  assert.equal(readToTv({ type: 'music.load', items: 'x', index: 0 }), null);
});

test('a queue message with gaps is tidied, never trusted: bad songs dropped, play unless told not to', () => {
  const m = readToTv({ type: 'music.load', items: [{ uid: 'p1', id: 'a' }, { uid: 'p2' }, null, { uid: '', id: 'c' }], index: 0, position: -5 });
  assert.deepEqual(m, { type: 'music.load', items: [{ uid: 'p1', id: 'a' }], index: 0, position: 0, autoplay: true, repeat: 'off' });
  // Nothing but the two fields of a song gets through (no address, no token).
  const extra = readToTv({ type: 'music.load', items: [{ uid: 'p1', id: 'a', url: 'http://x/?ApiKey=1' }], index: 0 });
  assert.deepEqual(extra.items, [{ uid: 'p1', id: 'a' }]);
});

test('added songs say where they go; commands are the known ones only', () => {
  assert.deepEqual(readToTv({ type: 'music.insert', items: [{ uid: 'p3', id: 'c' }], before: 'p2' }), { type: 'music.insert', items: [{ uid: 'p3', id: 'c' }], before: 'p2' });
  assert.deepEqual(readToTv({ type: 'music.insert', items: [{ uid: 'p3', id: 'c' }] }), { type: 'music.insert', items: [{ uid: 'p3', id: 'c' }], before: null });
  assert.equal(readToTv({ type: 'music.insert', items: [] }), null);
  for (const type of ['music.play', 'music.pause', 'music.next', 'music.previous', 'music.stop']) assert.deepEqual(readToTv({ type }), { type });
  assert.deepEqual(readToTv({ type: 'music.seek', position: 61.5 }), { type: 'music.seek', position: 61.5 });
  assert.deepEqual(readToTv({ type: 'music.seek', position: 'x' }), { type: 'music.seek', position: 0 });
  assert.equal(readToTv({ type: 'music.delete' }), null);
  assert.equal(readToTv({ type: 'error' }), null);
  assert.equal(readToTv({}), null);
});

test('the TV reports playing, paused and loading with the phone\'s name for the song', () => {
  assert.deepEqual(tvMusicState(view()), { type: 'music.state', uid: 'p1', state: 'playing', position: 12, duration: 200, repeat: 'off' });
  assert.equal(tvMusicState(view({ playing: false })).state, 'paused');
  assert.equal(tvMusicState(view({ buffering: true })).state, 'buffering');
  assert.equal(tvMusicState(view({ repeat: 'single' })).repeat, 'single');
  assert.equal(tvMusicState(view({ repeat: 'all' })).repeat, 'off');
});

test('the last song played out reads as finished; a pause near the end of an earlier song does not', () => {
  const end = tvMusicState(view({ playing: false, position: 199.6, last: true }));
  assert.equal(end.state, 'idle');
  assert.equal(end.idle, 'finished');
  assert.equal(end.uid, 'p1');
  assert.equal(tvMusicState(view({ playing: false, position: 199.6, last: false })).state, 'paused');
  assert.equal(tvMusicState(view({ playing: false, position: 100, last: true })).state, 'paused');
  assert.equal(tvMusicState(view({ playing: false, position: 199.6, last: true, repeat: 'single' })).state, 'paused');
  // A song whose length isn't known yet is never "finished".
  assert.equal(tvMusicState(view({ playing: false, position: 0, duration: 0, last: true })).state, 'paused');
});

test('other music started on the TV reads as interrupted, with no song of the phone\'s', () => {
  for (const v of [view({ uid: undefined }), view({ hasSong: false })]) {
    const s = tvMusicState(v);
    assert.equal(s.uid, null);
    assert.equal(s.state, 'idle');
    assert.equal(s.idle, 'interrupted');
  }
});

test('the phone reads a report back as the TV wrote it, and ignores anything else', () => {
  for (const v of [view(), view({ playing: false, position: 199.6, last: true }), view({ hasSong: false }), view({ buffering: true, repeat: 'single' })]) {
    const s = tvMusicState(v);
    assert.deepEqual(readTvMusicState(JSON.parse(JSON.stringify(s))), { idle: undefined, ...s });
  }
  assert.equal(readTvMusicState({ type: 'music.state', state: 'dancing' }), null);
  assert.equal(readTvMusicState({ type: 'hello', app: 'tv' }), null);
  assert.deepEqual(readTvMusicState({ type: 'music.state', state: 'playing', uid: 5, position: 'x' }), { type: 'music.state', uid: null, state: 'playing', idle: undefined, position: 0, duration: 0, repeat: 'off' });
});

test('a report becomes the status the phone follows: our song, its item, the queue it gave', () => {
  const st = statusFromTv({ type: 'music.state', uid: 'p2', state: 'paused', position: 3, duration: 100, repeat: 'single' }, given);
  assert.equal(st.playerState, 'paused');
  assert.equal(st.idleReason, null);
  assert.deepEqual(st.customData, given[1].customData);
  assert.equal(st.currentItemId, 8);
  assert.deepEqual(st.queueItems, [
    { itemId: 7, customData: given[0].customData },
    { itemId: 8, customData: given[1].customData },
  ]);
  assert.equal(st.repeatMode, 'single');
});

test('a song the phone never gave, or none, is never taken for ours', () => {
  for (const uid of ['p9', null]) {
    const st = statusFromTv({ type: 'music.state', uid, state: 'idle', idle: 'interrupted', position: 0, duration: 0, repeat: 'off' }, given);
    assert.deepEqual(st.customData, { kind: 'other' });
    assert.equal(st.currentItemId, undefined);
    assert.equal(st.idleReason, 'interrupted');
  }
  const done = statusFromTv({ type: 'music.state', uid: 'p2', state: 'idle', idle: 'finished', position: 100, duration: 100, repeat: 'off' }, given);
  assert.equal(done.idleReason, 'finished');
  assert.equal(statusFromTv({ type: 'music.state', uid: 'p2', state: 'idle', position: 0, duration: 0, repeat: 'off' }, given).idleReason, 'interrupted');
});

test('the phone may ask the TV to say again what it is playing', () => {
  assert.deepEqual(readToTv({ type: 'music.state?' }), { type: 'music.state?' });
  assert.deepEqual(readToTv({ type: 'music.state?', position: 5 }), { type: 'music.state?' });
});

// ---------- A music queue that arrives with a cast video (owner's Shield, 2026-12-27) ----------

test('a video cast while the queue was being looked up wins over the music', async () => {
  const { musicYieldsToVideo } = await import('../src/lib/castMusicRules.ts');
  assert.equal(musicYieldsToVideo({ musicAt: 10_000, videoAt: 10_300 }), true);
});

test('a video cast just before the queue arrived wins too', async () => {
  const { musicYieldsToVideo } = await import('../src/lib/castMusicRules.ts');
  assert.equal(musicYieldsToVideo({ musicAt: 10_000, videoAt: 9_000 }), true);
});

test('music chosen well after a video was cast plays, and so does music with no video at all', async () => {
  const { musicYieldsToVideo, VIDEO_FIRST_MS } = await import('../src/lib/castMusicRules.ts');
  assert.equal(musicYieldsToVideo({ musicAt: 100_000, videoAt: 100_000 - VIDEO_FIRST_MS - 1 }), false);
  assert.equal(musicYieldsToVideo({ musicAt: 100_000, videoAt: null }), false);
});
