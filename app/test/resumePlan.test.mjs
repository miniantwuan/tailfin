// Unit tests for Resume listening's rules (src/lib/resumePlan.ts).
// Run: cd app && npm test
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { KEEP_AFTER, KEEP_BEFORE, SAVE_EVERY_S, choose, rebuild, saveNeeded, snapshot, toSaved, windowOf } from '../src/lib/resumePlan.ts';

const id = (n) => n.toString(16).padStart(32, '0');
const track = (n, extra = {}) => ({ id: id(n), name: `Song ${n}`, artist: 'Artist', duration: 200, ...extra });
const entry = (n, extra = {}) => ({ ...track(n), uid: `u${n}`, playSessionId: `p${n}`, ...extra });
const playing = (over = {}) => {
  const queue = over.queue ?? [entry(1), entry(2), entry(3), entry(4)];
  return { queue, index: 1, position: 30, playing: true, shuffle: false, repeat: 'none', source: 'Favorites', unshuffledOrder: queue.map((e) => e.uid), ...over };
};
const none = () => undefined;

// ---- snapshot / toSaved ----

test('a snapshot keeps the songs whole, without the slot ids, and marks queued songs and DJ reasons', () => {
  const s = playing({ queue: [entry(1), entry(2, { queued: true }), entry(3)], source: 'DJ' });
  const snap = snapshot(s, 'user1', 'q1', (tid) => (tid === id(3) ? 'Similar to Radiohead' : undefined), id(77));
  assert.equal(snap.start, 0);
  assert.equal(snap.index, 1);
  assert.deepEqual(snap.queue.tracks, [track(1), { ...track(2), queued: true }, { ...track(3), why: 'Similar to Radiohead' }]);
  assert.equal(snap.queue.userId, 'user1');
  assert.equal(snap.queue.djAfter, id(77));
  assert.equal(snap.queue.order, undefined); // not shuffled: the queue's own order
});

test('nothing queued gives no snapshot', () => {
  assert.equal(snapshot(playing({ queue: [], index: 0 }), 'user1', 'q1', none), null);
});

test('a shuffled snapshot keeps the order from before the shuffle, as places in the saved queue', () => {
  const queue = [entry(3), entry(1), entry(2)];
  const snap = snapshot(playing({ queue, index: 0, shuffle: true, unshuffledOrder: ['u1', 'u2', 'u3'] }), 'user1', 'q1', none);
  assert.deepEqual(snap.queue.order, [1, 2, 0]);
});

test('a very long queue is saved as a window around the current song', () => {
  const queue = Array.from({ length: 3000 }, (_, i) => entry(i + 1));
  const s = playing({ queue, index: 1000, shuffle: true, unshuffledOrder: queue.map((e) => e.uid).reverse() });
  const snap = snapshot(s, 'user1', 'q1', none);
  assert.equal(snap.start, 1000 - KEEP_BEFORE);
  assert.equal(snap.queue.tracks.length, KEEP_BEFORE + 1 + KEEP_AFTER);
  assert.equal(snap.queue.tracks[snap.index].id, queue[1000].id);
  // The order only names songs inside the window, each once.
  assert.equal(snap.queue.order.length, snap.queue.tracks.length);
  assert.equal(new Set(snap.queue.order).size, snap.queue.order.length);
  assert.deepEqual(windowOf(10, 3), { start: 0, end: 10 });
});

test("the server's form is ids only, with the position to a tenth of a second", () => {
  const snap = snapshot(playing({ queue: [entry(1), entry(2, { queued: true })], index: 0 }), 'user1', 'q1', none);
  assert.deepEqual(toSaved(snap.queue, 0, 12.3456), {
    queueId: 'q1',
    queue: [{ id: id(1) }, { id: id(2), queued: true }],
    index: 0,
    position: 12.3,
    source: 'Favorites',
    shuffle: false,
    repeat: 'none',
  });
});

// ---- rebuild ----

const found = (...ns) => new Map(ns.map((n) => [id(n), track(n, { name: `Fresh ${n}` })]));
const savedIds = (...ns) => ns.map((n) => ({ id: id(n) }));

test('every song still there: same place, same moment, fresh details', () => {
  const r = rebuild({ tracks: savedIds(1, 2, 3), index: 1, position: 42 }, found(1, 2, 3));
  assert.deepEqual(r.tracks.map((t) => t.name), ['Fresh 1', 'Fresh 2', 'Fresh 3']);
  assert.deepEqual([r.index, r.position, r.dropped], [1, 42, 0]);
});

test('ids with dashes or capitals still match', () => {
  const dashed = `${id(2).slice(0, 8)}-${id(2).slice(8, 12)}-${id(2).slice(12, 16)}-${id(2).slice(16, 20)}-${id(2).slice(20)}`.toUpperCase();
  const r = rebuild({ tracks: [{ id: dashed }], index: 0, position: 5 }, found(2));
  assert.equal(r.tracks[0].name, 'Fresh 2');
});

test('a song that left the library before the current one drops out and the current song keeps its moment', () => {
  const r = rebuild({ tracks: savedIds(1, 2, 3), index: 2, position: 42 }, found(2, 3));
  assert.deepEqual(r.tracks.map((t) => t.id), [id(2), id(3)]);
  assert.deepEqual([r.index, r.position, r.dropped], [1, 42, 1]);
});

test('the current song is gone: the next one that is still there, from its start', () => {
  const r = rebuild({ tracks: savedIds(1, 2, 3, 4), index: 1, position: 42 }, found(1, 4));
  assert.deepEqual([r.tracks[r.index].id, r.position], [id(4), 0]);
});

test('the current song and everything after it are gone: the last song left, from its start', () => {
  const r = rebuild({ tracks: savedIds(1, 2, 3), index: 1, position: 42 }, found(1));
  assert.deepEqual([r.index, r.position], [0, 0]);
});

test('nothing left gives null', () => {
  assert.equal(rebuild({ tracks: savedIds(1, 2), index: 0, position: 1 }, new Map()), null);
});

test('queued marks, DJ reasons and the unshuffled order follow the songs that stay', () => {
  const tracks = [{ id: id(1) }, { id: id(2), queued: true }, { id: id(3), why: 'One you play a lot' }, { id: id(4) }];
  const r = rebuild({ tracks, order: [3, 2, 1, 0], index: 0, position: 0 }, found(1, 3, 4));
  assert.deepEqual(r.tracks.map((t) => [t.id, t.queued, t.why]), [[id(1), undefined, undefined], [id(3), undefined, 'One you play a lot'], [id(4), undefined, undefined]]);
  assert.deepEqual(r.order, [2, 1, 0]);
});

test("this phone's own queue, part checked: unchecked songs stay as saved, checked ones that are gone drop", () => {
  const tracks = [track(1), track(2), track(3), track(4)];
  // Songs 2 and 3 were looked up; only 3 is still there.
  const r = rebuild({ tracks, index: 1, position: 9 }, found(3), new Set([id(2), id(3)]));
  assert.deepEqual(r.tracks.map((t) => t.name), ['Song 1', 'Fresh 3', 'Song 4']);
  assert.deepEqual([r.index, r.position, r.dropped], [1, 0, 1]);
});

// ---- saveNeeded ----

const markOf = (s, over = {}) => ({ queue: s.queue, shuffle: s.shuffle, repeat: s.repeat, source: s.source, start: 0, count: s.queue.length, index: s.index, position: s.position, playing: s.playing, ...over });

test('nothing saved yet, or nothing queued', () => {
  assert.equal(saveNeeded(null, playing()), 'queue');
  assert.equal(saveNeeded(null, playing({ queue: [], index: 0 })), null);
});

test('nothing changed: no save', () => {
  const s = playing();
  assert.equal(saveNeeded(markOf(s), s), null);
  assert.equal(saveNeeded(markOf(s), { ...s, position: s.position + SAVE_EVERY_S - 1 }), null);
});

test('a new queue, shuffle, repeat or source saves the queue', () => {
  const s = playing();
  const m = markOf(s);
  assert.equal(saveNeeded(m, { ...s, queue: [...s.queue] }), 'queue');
  assert.equal(saveNeeded(m, { ...s, shuffle: true }), 'queue');
  assert.equal(saveNeeded(m, { ...s, repeat: 'all' }), 'queue');
  assert.equal(saveNeeded(m, { ...s, source: null }), 'queue');
});

test('the next song, a pause, time passing or a seek while paused saves the moment', () => {
  const s = playing();
  const m = markOf(s);
  assert.equal(saveNeeded(m, { ...s, index: 2, position: 0 }), 'moment');
  assert.equal(saveNeeded(m, { ...s, playing: false }), 'moment');
  assert.equal(saveNeeded(m, { ...s, position: s.position + SAVE_EVERY_S }), 'moment');
  const paused = { ...s, playing: false };
  assert.equal(saveNeeded(markOf(paused), paused), null);
  assert.equal(saveNeeded(markOf(paused), { ...paused, position: 90 }), 'moment');
  // Starting to play again is not a save by itself.
  assert.equal(saveNeeded(markOf(paused), { ...paused, playing: true }), null);
});

test('nearing the end of a saved window of a longer queue saves the queue again', () => {
  const queue = Array.from({ length: 2000 }, (_, i) => entry(i + 1));
  const s = playing({ queue, index: 0 });
  const m = markOf(s, { start: 0, count: 501 });
  assert.equal(saveNeeded(m, { ...s, index: 400, position: 0 }), 'moment');
  assert.equal(saveNeeded(m, { ...s, index: 497, position: 0 }), 'queue');
  assert.equal(saveNeeded(m, { ...s, index: 600, position: 0 }), 'queue');
  // The whole queue is saved: its last songs are just moments.
  const whole = markOf(s);
  assert.equal(saveNeeded(whole, { ...s, index: 1999, position: 0 }), 'moment');
});

// ---- choose ----

const local = (over = {}) => ({ queueId: 'q1', moment: { queueId: 'q1', index: 0, position: 0, serverSavedAt: 1000, unsynced: false, ...over } });

test('nothing anywhere, or only one side', () => {
  assert.equal(choose(null, null), 'none');
  assert.equal(choose(null, { queueId: 'q9', savedAt: 5 }), 'server');
  assert.equal(choose(local(), null), 'local');
});

test("the server has what this phone sent last: this phone's", () => {
  assert.equal(choose(local(), { queueId: 'q1', savedAt: 1000 }), 'local');
});

test('another device saved since: its queue, or only its moment when the queue is the same', () => {
  assert.equal(choose(local(), { queueId: 'q2', savedAt: 2000 }), 'server');
  assert.equal(choose(local(), { queueId: 'q1', savedAt: 2000 }), 'server-moment');
});

test('this phone has changes the server never got: this phone wins, even over a newer save', () => {
  assert.equal(choose(local({ unsynced: true }), { queueId: 'q2', savedAt: 2000 }), 'local');
  assert.equal(choose(local({ unsynced: true, serverSavedAt: null }), { queueId: 'q2', savedAt: 2000 }), 'local');
});

test('this phone never reached the server and has nothing unsent: the server', () => {
  assert.equal(choose(local({ serverSavedAt: null }), { queueId: 'q2', savedAt: 2000 }), 'server');
});
