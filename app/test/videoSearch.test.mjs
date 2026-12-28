// Unit tests for the TV's title search (src/lib/videoSearch.ts).
// Run: cd app && npm test
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { searchVideos } from '../src/lib/videoSearch.ts';

const titles = [
  { Name: 'Amélie' },
  { Name: 'The Matrix' },
  { Name: 'The Matrix Reloaded' },
  { Name: 'Matilda' },
  { Name: 'WALL·E' },
  { Name: 'Spider-Man: Into the Spider-Verse' },
  { Name: 'Steins;Gate', OriginalTitle: 'シュタインズ・ゲート' },
  { Name: 'Animatrix' },
];
const names = (q) => searchVideos(titles, q).map((t) => t.Name);

test('nothing typed finds nothing', () => {
  assert.deepEqual(names(''), []);
  assert.deepEqual(names('  ·  '), []);
});

test('each typed word must start a word of the title', () => {
  assert.deepEqual(names('mat'), ['Matilda', 'The Matrix', 'The Matrix Reloaded']);
  assert.deepEqual(names('matrix rel'), ['The Matrix Reloaded']);
  // "trix" is inside Matrix and Animatrix but starts no word.
  assert.deepEqual(names('trix'), []);
});

test('accents, case and punctuation do not matter', () => {
  assert.deepEqual(names('amelie'), ['Amélie']);
  assert.deepEqual(names('wall e'), ['WALL·E']);
  assert.deepEqual(names('SPIDER VERSE'), ['Spider-Man: Into the Spider-Verse']);
});

test('an exact title, then titles starting with what was typed, then the rest A to Z', () => {
  assert.deepEqual(names('the matrix'), ['The Matrix', 'The Matrix Reloaded']);
  assert.deepEqual(names('matrix'), ['The Matrix', 'The Matrix Reloaded']);
});

test('the original title matches too', () => {
  assert.deepEqual(names('シュタインズ'), ['Steins;Gate']);
});
