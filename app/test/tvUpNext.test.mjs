// The TV's one "Continue watching" row (src/tv/lib/upNext.ts): order and one tile per show.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeUpNext, upNextNote } from '../src/tv/lib/upNext.ts';

const ep = (Id, SeriesId, at, ticks = 0) => ({ Id, SeriesId, Type: 'Episode', Name: Id, RunTimeTicks: 30 * 60 * 10_000_000, UserData: { LastPlayedDate: at, PlaybackPositionTicks: ticks } });
const movie = (Id, at, ticks) => ({ Id, Type: 'Movie', Name: Id, RunTimeTicks: 100 * 60 * 10_000_000, UserData: { LastPlayedDate: at, PlaybackPositionTicks: ticks } });
const ids = (xs) => xs.map((x) => x.Id);

test('half-watched and next episodes interleave by when the show was last watched', () => {
  const resume = [movie('m1', '2026-12-24T20:00:00Z', 5), ep('a3', 'A', '2026-12-20T20:00:00Z', 5)];
  const next = [ep('b5', 'B', undefined), ep('c2', 'C', undefined)];
  const watched = [ep('b4', 'B', '2026-12-25T01:00:00Z'), ep('c1', 'C', '2026-12-22T01:00:00Z'), ep('b3', 'B', '2026-12-10T01:00:00Z')];
  assert.deepEqual(ids(mergeUpNext(resume, next, watched)), ['b5', 'm1', 'c2', 'a3']);
});

test('a show appears once: whichever was watched later', () => {
  const resume = [ep('a2', 'A', '2026-12-20T20:00:00Z', 5)];
  const next = [ep('a6', 'A', undefined)];
  assert.deepEqual(ids(mergeUpNext(resume, next, [ep('a5', 'A', '2026-12-24T20:00:00Z')])), ['a6']);
  assert.deepEqual(ids(mergeUpNext(resume, next, [ep('a5', 'A', '2026-12-01T20:00:00Z')])), ['a2']);
});

test('next episodes without a known date keep their order after the dated ones', () => {
  const resume = [ep('a2', 'A', '2026-12-20T20:00:00Z', 5)];
  const next = [ep('x1', 'X', undefined), ep('y1', 'Y', undefined)];
  assert.deepEqual(ids(mergeUpNext(resume, next, [])), ['a2', 'x1', 'y1']);
  assert.deepEqual(ids(mergeUpNext(resume, next)), ['a2', 'x1', 'y1']);
});

test('the tile says whether it continues or starts a new episode', () => {
  assert.equal(upNextNote(ep('a2', 'A', undefined, 10 * 60 * 10_000_000)), 'Continue · 20 min left');
  assert.equal(upNextNote(ep('a3', 'A', undefined)), 'Next episode');
  assert.equal(upNextNote(movie('m', undefined, 40 * 60 * 10_000_000)), 'Continue · 60 min left');
});
