import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'tsx/esm/api';

register();
const { categoriesOf, isAnime } = await import('../src/categories.ts');
const keys = (item) => categoriesOf({ Id: 'x', ...item }).map((c) => c.key);

test('anime is its own category, apart from western animation and Japanese live action', () => {
  // Tagged anime by TMDB, even when another source added Comedy.
  assert.deepEqual(keys({ Genres: ['Animation', 'Comedy', 'Sci-Fi & Fantasy', 'Drama'], Tags: ['anime'] }), ['anime', 'scifi', 'comedy']);
  // Animated and Japanese: original language, kana in the title, or made in Japan.
  assert.ok(isAnime({ Id: 'a', Genres: ['Animation'], OriginalLanguage: 'ja' }));
  assert.ok(isAnime({ Id: 'b', Genres: ['Animation'], OriginalTitle: 'そらのしま' }));
  assert.ok(isAnime({ Id: 'c', Genres: ['Animation'], ProductionLocations: ['Japan'] }));
  // Western animation stays Animation.
  assert.deepEqual(keys({ Genres: ['Animation', 'Family', 'Comedy'], ProductionLocations: ['United States of America'] }), ['animation', 'family', 'comedy']);
  // Japanese live action isn't anime.
  assert.ok(!isAnime({ Id: 'd', Genres: ['Drama', 'Crime'], OriginalLanguage: 'ja', ProductionLocations: ['Japan'] }));
});

test('every other title only counts in its main one or two genres, specific before broad', () => {
  assert.deepEqual(keys({ Genres: ['Comedy', 'Drama', 'Horror', 'Mystery'] }), ['horror', 'crime']);
  assert.deepEqual(keys({ Genres: ['Drama'] }), ['drama']);
  assert.deepEqual(keys({ Genres: [] }), []);
});
