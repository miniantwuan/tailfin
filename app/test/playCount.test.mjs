// Unit tests for the 30-second play-count rule (src/lib/playCount.ts).
// Run: cd app && npm test   (node --test with Node's TypeScript type stripping; Node 22.6+)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { END_SLACK_S, PLAY_AFTER_S, SongPlay } from '../src/lib/playCount.ts';

/** A SongPlay with a recording sender. */
function make(duration = 200, uid = 'u1') {
  const sent = [];
  const send = (event, pos, paused) => {
    sent.push([event, Math.round(pos * 10) / 10, paused]);
    return Promise.resolve();
  };
  return { p: new SongPlay({ uid, duration }, send), sent };
}

/** Plays from `from` to `to` seconds in 0.5 s readings (like the phone's status updates). Returns the clock. */
function playRange(p, from, to, t0 = 0, opts = {}) {
  let t = t0;
  for (let pos = from; pos <= to + 1e-9; pos += 0.5) {
    p.observe(pos, opts.playing ?? true, t, opts.repeatOne ?? false);
    t += 500;
  }
  return t;
}

const settle = () => new Promise((r) => setTimeout(r, 0));

test('a song skipped at 5 s sends nothing', async () => {
  const { p, sent } = make();
  playRange(p, 0, 5);
  assert.equal(p.finish(), false);
  await settle();
  assert.deepEqual(sent, []);
});

test('start goes out after 30 s of listening, with the current position', async () => {
  const { p, sent } = make();
  playRange(p, 0, 29.5);
  await settle();
  assert.deepEqual(sent, []);
  playRange(p, 30, 35, 59_000);
  await settle();
  assert.deepEqual(sent, [['start', 30, false]]);
  assert.equal(p.counted, true);
  assert.equal(p.plays, 1);
});

test('left part-way: stopped carries the song’s own last position', async () => {
  const { p, sent } = make();
  playRange(p, 0, 42);
  p.finish();
  await settle();
  assert.deepEqual(sent, [['start', 30, false], ['stopped', 42, true]]);
});

test('played to its natural end: stopped carries the song’s length', async () => {
  const { p, sent } = make(200);
  playRange(p, 0, 199);
  assert.equal(p.nearEnd(), true);
  p.finish();
  await settle();
  assert.deepEqual(sent.at(-1), ['stopped', 200, true]);
});

test('seeks do not count: a jump forward (told or not) adds nothing', async () => {
  const { p, sent } = make();
  let t = playRange(p, 0, 10); // ~10 s
  p.seekTo(100, t);
  t = playRange(p, 100.5, 110, t + 100); // ~10 s
  // A jump the player made without a seek call (60 s ahead in half a second): not listening.
  p.observe(170, true, t);
  t = playRange(p, 170.5, 175, t + 500); // ~5 s
  assert.ok(p.listened < PLAY_AFTER_S, `listened ${p.listened}`);
  assert.equal(p.counted, false);
  playRange(p, 175.5, 190, t);
  await settle();
  assert.equal(sent[0][0], 'start');
  assert.equal(sent[0][1], 180); // 10 + 10 + 5 + 5 s of listening
});

test('a jump back is not listening either, and paused readings add nothing', () => {
  const { p } = make();
  let t = playRange(p, 0, 20);
  p.observe(5, true, t);
  t = playRange(p, 5, 6, t + 500, { playing: false });
  assert.equal(p.listened, 20);
});

test('a song seeked to its end before 30 s of listening is not counted', async () => {
  const { p, sent } = make(200);
  let t = playRange(p, 0, 10);
  p.seekTo(195, t);
  playRange(p, 195, 200, t + 500);
  p.finish();
  await settle();
  assert.deepEqual(sent, []);
});

test('a short song counts when it plays to its natural end, start before stopped', async () => {
  const { p, sent } = make(20);
  playRange(p, 0, 19.5);
  assert.equal(p.counted, false);
  p.finish(true);
  await settle();
  assert.deepEqual(sent, [['start', 20, false], ['stopped', 20, true]]);
});

test('a short song left part-way sends nothing', async () => {
  const { p, sent } = make(20);
  playRange(p, 0, 10);
  p.finish();
  await settle();
  assert.deepEqual(sent, []);
});

test('stopped waits for start to be sent', async () => {
  const order = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const p = new SongPlay({ uid: 'u', duration: 20 }, (event) => {
    order.push(`${event}:sent`);
    return event === 'start' ? gate.then(() => order.push('start:done')) : Promise.resolve();
  });
  p.finish(true);
  await settle();
  assert.deepEqual(order, ['start:sent']);
  release();
  await settle();
  await settle();
  assert.deepEqual(order, ['start:sent', 'start:done', 'stopped:sent']);
});

test('phone + TV time add up to one play (20 s + 10 s), counted once, by whoever holds it', async () => {
  const phone = [];
  const tv = [];
  const p = new SongPlay({ uid: 'u', duration: 200 }, (e, pos) => void phone.push([e, Math.round(pos)]));
  let t = playRange(p, 0, 20);
  // castBridge.handOff(): the TV takes it from the same moment (seekTo the start time), with its own sender.
  p.send = (e, pos) => void tv.push([e, Math.round(pos)]);
  t += 4_000; // loading on the TV
  p.seekTo(20, t);
  // The TV's clock ticks once a second.
  for (let pos = 21; pos <= 35; pos++) p.observe(pos, true, (t += 1000));
  await settle();
  assert.deepEqual(phone, []);
  assert.deepEqual(tv, [['start', 30]]);
  // And back: the phone carries on with the same play (no second start).
  p.send = (e, pos) => void phone.push([e, Math.round(pos)]);
  p.seekTo(35, t);
  playRange(p, 35.5, 60, t + 500);
  p.finish();
  await settle();
  assert.deepEqual(tv, [['start', 30]]);
  assert.deepEqual(phone, [['stopped', 60]]);
});

test('readings far apart (app suspended while casting) count when they match the time that passed', () => {
  const { p } = make();
  p.observe(10, true, 0);
  p.observe(110, true, 100_000); // 100 s later, 100 s further: real listening
  assert.ok(Math.abs(p.listened - 100) < 0.01);
  const { p: q } = make();
  q.observe(10, true, 0);
  q.observe(110, true, 1_000); // 100 s further in 1 s: a seek
  assert.equal(q.listened, 0);
});

test('repeat one: each full loop is a new play', async () => {
  const { p, sent } = make(60);
  let t = playRange(p, 0, 59.5, 0, { repeatOne: true });
  t = playRange(p, 0, 59.5, t, { repeatOne: true });
  playRange(p, 0, 10, t, { repeatOne: true });
  await settle();
  // Two full loops, each counted and stopped at its length; the third (10 s so far) not yet.
  assert.deepEqual(sent, [['start', 30, false], ['stopped', 60, true], ['start', 30, false], ['stopped', 60, true]]);
  assert.equal(p.plays, 2);
  assert.equal(p.counted, false);
});

test('repeat one: going back to the start with Previous is a seek, not a loop', async () => {
  const { p, sent } = make(60);
  let t = playRange(p, 0, 59, 0, { repeatOne: true });
  p.seekTo(0, t);
  playRange(p, 0, 5, t + 500, { repeatOne: true });
  await settle();
  assert.deepEqual(sent, [['start', 30, false]]);
  assert.ok(59 - END_SLACK_S > 0);
});

test('progress is only sent once the song counts, and finish is final', async () => {
  const { p, sent } = make();
  p.progress(5, false, 0);
  playRange(p, 0, 31);
  p.progress(31, true, 70_000);
  p.finish();
  p.finish();
  p.observe(40, true, 80_000);
  playRange(p, 40, 90, 81_000);
  await settle();
  assert.deepEqual(sent, [['start', 30, false], ['progress', 31, true], ['stopped', 31, true]]);
});
