import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'tsx/esm/api';

// Load the TypeScript source directly (the server itself runs it with tsx too).
register();
const { familyOf, mainFamily, artistFamily } = await import('../src/genres.ts');

test('specific beets tags fall into a handful of families', () => {
  const cases = {
    'Melodic Metalcore': 'metal',
    'Symphonic Metal': 'metal',
    'Thrash Metal': 'metal',
    Deathcore: 'metal',
    'Post-Hardcore': 'punk',
    'Pop Punk': 'punk',
    'Alternative Rock': 'indie',
    'Indie Pop': 'indie',
    Shoegaze: 'indie',
    'Hip Hop': 'hiphop',
    'Trap': 'hiphop',
    'Deep House': 'electronic',
    'Drum and Bass': 'electronic',
    'Lo-Fi': 'chill',
    Ambient: 'chill',
    'Neo Soul': 'rnb',
    'R&B': 'rnb',
    'Classic Rock': 'rock',
    Rock: 'rock',
    'Dance Pop': 'pop',
    'Synthpop': 'pop',
    'K-Pop': 'pop',
    Dancehall: 'reggae',
    'Garage Rock': 'rock',
    'UK Garage': 'electronic',
    'Hardcore Hip Hop': 'hiphop',
    'Emo Rap': 'hiphop',
    'Happy Hardcore': 'electronic',
    'Piano Rock': 'rock',
    'Rock Opera': 'rock',
    'Lo-Fi Hip Hop': 'chill',
    'Trip Hop': 'chill',
    'Latin Trap': 'latin',
    'Post-Punk': 'indie',
    'New Wave': 'indie',
    Gospel: 'rnb',
    'Country Gospel': 'country',
    Christmas: 'holiday',
    Opera: 'classical',
    Pop: 'pop',
    'Video Game Music': 'soundtrack',
    Bluegrass: 'country',
    'Kazoo Polka': 'other',
  };
  for (const [tag, family] of Object.entries(cases)) assert.equal(familyOf(tag).key, family, tag);
});

test('common specific tags all find a family, except the truly genre-less ones', () => {
  const cases = {
    'big band': 'jazz', merseybeat: 'rock', ballad: 'pop', psychedelic: 'rock', 'beat music': 'rock', 'easy listening': 'pop',
    'neo-psychedelia': 'indie', progressive: 'rock', easycore: 'punk', horrorcore: 'hiphop', 'neue deutsche härte': 'metal',
    ebm: 'electronic', 'dark cabaret': 'indie', mod: 'rock', swancore: 'punk', 'music hall': 'pop', drone: 'chill',
    rapcore: 'metal', 'new rave': 'electronic', 'red dirt': 'country', emocore: 'punk', darksynth: 'electronic',
    'post-minimalism': 'classical', 'baltimore club': 'electronic', 'jersey club': 'electronic', 'urban cowboy': 'country',
    glam: 'rock', eurodance: 'electronic', 'dirty south': 'hiphop', wave: 'electronic', 'dark wave': 'indie', dub: 'reggae',
    'honky tonk': 'country', lounge: 'jazz', schlager: 'pop', Vocal: 'jazz', 'brill building': 'pop', glitch: 'electronic',
    freestyle: 'electronic', 'baroque pop': 'indie', 'blues rock': 'rock', 'g-funk': 'hiphop', 'rap rock': 'rock',
    'rap metal': 'metal', 'funk rock': 'rock', 'british rhythm & blues': 'rock', 'latin rock': 'rock', 'new jack swing': 'rnb',
    electronicore: 'metal', celtic: 'country', 'reggae rock': 'rock', 'christmas music': 'holiday',
  };
  for (const [tag, family] of Object.entries(cases)) assert.equal(familyOf(tag).key, family, tag);
  for (const tag of ['experimental', 'avant-garde', 'spoken word', 'non-music', 'poetry']) assert.equal(familyOf(tag).key, 'other', tag);
});

test('an album belongs to one main family: most of its tags, the first tag breaking ties', () => {
  assert.equal(mainFamily(['country gospel', 'country']).key, 'country'); // a country singer's gospel album
  assert.equal(mainFamily(['hip hop', 'gospel']).key, 'hiphop'); // a rapper's gospel album
  assert.equal(mainFamily(['latin rock', 'rock', 'latin']).key, 'rock'); // a latin-rock album
  assert.equal(mainFamily(['latin', 'rock']).key, 'latin'); // a tie goes to the first tag
  assert.equal(mainFamily(['experimental']).key, 'other');
  assert.equal(mainFamily([]).key, 'other');
});

test('an artist has one family from all their albums, and broad tags count for less', () => {
  // A gothic metal band with one orchestral album stays Metal.
  assert.equal(artistFamily([['alternative metal', 'gothic metal', 'nu metal'], ['alternative metal'], ['orchestral', 'classical crossover']]).key, 'metal');
  // A prog/experimental rock artist with one classical collaboration stays Rock.
  assert.equal(artistFamily([['rock', 'progressive rock', 'experimental rock'], ['jazz rock', 'rock'], ['classical', 'modern classical']]).key, 'rock');
  // A pop-rock boy band is Pop, not Rock.
  assert.equal(artistFamily([['pop rock', 'pop punk', 'pop'], ['pop rock', 'rock']]).key, 'pop');
  // A pop-punk band with "rock" and "pop rock" on some albums isn't Rock.
  assert.notEqual(artistFamily([['pop punk', 'emo', 'alternative rock'], ['pop rock', 'new wave', 'rock']]).key, 'rock');
  // Tropical / beach rock is Country & Folk.
  assert.equal(artistFamily([['tropical rock', 'country rock', 'soft rock']]).key, 'country');
  // No tags anywhere: Other.
  assert.equal(artistFamily([]).key, 'other');
});

test('industrial rock is Rock, not Electronic (Nine Inch Nails)', () => {
  assert.equal(familyOf('Industrial Rock').key, 'rock');
  assert.equal(familyOf('Industrial').key, 'rock');
  assert.equal(familyOf('Industrial Metal').key, 'metal');
  assert.equal(familyOf('Electro-Industrial').key, 'electronic');
  assert.equal(artistFamily([['Industrial Rock', 'Industrial'], ['Ambient', 'Electronic'], ['Industrial Rock', 'Industrial']]).key, 'rock');
});
