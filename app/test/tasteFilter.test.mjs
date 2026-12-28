// Unit tests for what Shuffle all and radio keep (src/lib/tasteFilter.ts): Dislike out, Less about half.
// Run: cd app && npm test
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyTaste, makeJudge } from '../src/lib/tasteFilter.ts';

const none = { songs: {}, artists: {} };
const empty = { artistIds: [], artistNames: [], songIds: [], families: [] };
const filter = {
  artistIds: ['AAAA-1111'],
  artistNames: ['Sleep Token'],
  songIds: ['song-x'],
  families: ['metal'],
  less: { artistIds: ['bbbb2222'], artistNames: ['Drake'], songIds: ['SONG-Y'], families: ['pop'] },
  lessKeep: 0.5,
};
const t = (id, artist, artistId) => ({ id, artist, artistId });

test('Dislike drops by song id, artist id and main artist name', () => {
  const judge = makeJudge(filter, none);
  assert.equal(judge(t('songx', 'Someone')), 'drop');
  assert.equal(judge(t('s1', 'Whoever', 'aaaa1111')), 'drop');
  assert.equal(judge(t('s2', 'sleep token, Guest')), 'drop');
  // A guest spot doesn't count: only the main (first) artist.
  assert.equal(judge(t('s3', 'Guest, Sleep Token')), 'keep');
});

test('Less marks by song id, artist id and name', () => {
  const judge = makeJudge(filter, none);
  assert.equal(judge(t('song-y', 'Someone')), 'less');
  assert.equal(judge(t('s1', 'X', 'BBBB-2222')), 'less');
  assert.equal(judge(t('s2', 'drake')), 'less');
  assert.equal(judge(t('s3', 'Radiohead')), 'keep');
});

test("This phone's own changes win over the server's lists", () => {
  const local = { songs: { songx: 'normal', songy: 'dislike' }, artists: { 'name:drake': 'normal', aaaa1111: 'less' } };
  const judge = makeJudge(filter, local);
  // Song back to Normal locally: falls through to its artist (none here): kept.
  assert.equal(judge(t('song-x', 'Someone')), 'keep');
  assert.equal(judge(t('song-y', 'Someone')), 'drop');
  assert.equal(judge(t('s2', 'Drake')), 'keep');
  assert.equal(judge(t('s1', 'Whoever', 'AAAA-1111')), 'less');
});

test('applyTaste keeps about half of the Less songs, none of the Dislikes', () => {
  const tracks = [
    ...Array.from({ length: 1000 }, (_, i) => t(`l${i}`, 'Drake')),
    ...Array.from({ length: 100 }, (_, i) => t(`d${i}`, 'Sleep Token')),
    ...Array.from({ length: 100 }, (_, i) => t(`k${i}`, 'Radiohead')),
  ];
  let seed = 7;
  const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const kept = applyTaste(tracks, filter, none, { random });
  const less = kept.filter((x) => x.artist === 'Drake').length;
  assert.ok(less > 430 && less < 570, `kept ${less} of 1000 Less songs`);
  assert.equal(kept.filter((x) => x.artist === 'Sleep Token').length, 0);
  assert.equal(kept.filter((x) => x.artist === 'Radiohead').length, 100);
});

test('lessKeep from the server is used; missing means 0.5', () => {
  const tracks = Array.from({ length: 10 }, (_, i) => t(`l${i}`, 'Drake'));
  assert.equal(applyTaste(tracks, { ...filter, lessKeep: 0 }, none).length, 0);
  assert.equal(applyTaste(tracks, { ...filter, lessKeep: 1 }, none).length, 10);
  assert.equal(applyTaste(tracks, { ...filter, lessKeep: undefined }, none, { random: () => 0.49 }).length, 10);
  assert.equal(applyTaste(tracks, { ...filter, lessKeep: undefined }, none, { random: () => 0.51 }).length, 0);
});

test('always-kept songs (a radio seed) stay even when disliked', () => {
  const tracks = [t('s0', 'Sleep Token'), t('s1', 'Sleep Token')];
  const kept = applyTaste(tracks, filter, none, { always: (_x, i) => i === 0 });
  assert.deepEqual(kept.map((x) => x.id), ['s0']);
});

test('no filter and no local changes keeps everything', () => {
  const tracks = [t('a', 'Drake'), t('b', 'Sleep Token')];
  assert.equal(applyTaste(tracks, null, none).length, 2);
  assert.equal(applyTaste(tracks, empty, none).length, 2);
});
