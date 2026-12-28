// The DJ's pure rules (src/djPlan.ts, src/tasteRules.ts), loaded straight from TypeScript through tsx.
// Seeded random numbers, so every run is the same.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { register } from 'tsx/esm/api';

register();
const plan = await import('../src/djPlan.ts');
const rules = await import('../src/tasteRules.ts');
const { DJ, seededRandom, weightedPick, scheduleSet, pickArtistSongs, fitsMood, widenedForMood, runLength } = plan;
const { makeTaste, tagKeyOf } = rules;
const { artistKey } = await import('../src/names.ts');

let rowId = 0;
const row = (kind, key, value, extra = {}) => ({
  id: ++rowId, user_id: 'u', kind, key, value, name: key, artist_name: null, mbid: null, jellyfin_id: null, mb_recording: null, tag_key: null, changed_at: '', ...extra,
});
const track = (id, artists, extra = {}) => ({
  Id: id, Name: `${id} title`, Artists: artists, ArtistItems: [...artists].reverse().map((n) => ({ Name: n, Id: `${n}-id` })), ...extra,
});

test('seeded random numbers repeat for the same seed and differ for another', () => {
  const a = seededRandom('x');
  const b = seededRandom('x');
  const c = seededRandom('y');
  const xs = Array.from({ length: 5 }, () => a());
  assert.deepEqual(xs, Array.from({ length: 5 }, () => b()));
  assert.notDeepEqual(xs, Array.from({ length: 5 }, () => c()));
  assert.ok(xs.every((x) => x >= 0 && x < 1));
});

test('More comes up about twice as often (seeded, 6000 picks), as a favourite and as the next artist', () => {
  const taste = makeTaste([row('artist', 'loved', 'more'), row('family', 'metal', 'more')]);
  assert.equal(taste.weightOf('loved', 'rock'), DJ.moreWeight);
  assert.equal(taste.weightOf('plain', 'rock'), 1);
  assert.equal(taste.weightOf('metalhead', 'metal'), DJ.moreWeight, 'a family on More lifts its artists');
  // Favourites: same plays, one on More (dj.ts weighs sqrt(score) x boost).
  const rng = seededRandom('more');
  const favs = [{ key: 'loved', score: 100 }, { key: 'plain', score: 100 }];
  const n = { loved: 0, plain: 0 };
  for (let i = 0; i < 6000; i++) n[weightedPick(favs, (f) => Math.sqrt(f.score) * taste.weightOf(f.key, 'rock'), rng).key]++;
  const ratio = n.loved / n.plain;
  assert.ok(ratio > 1.85 && ratio < 2.15, `More picked ${ratio.toFixed(2)}x as often`);
  // Next artist: same Last.fm match, one in a family on More.
  const next = [{ key: 'metalhead', fam: 'metal' }, { key: 'plain', fam: 'rock' }];
  const m = { metalhead: 0, plain: 0 };
  for (let i = 0; i < 6000; i++) m[weightedPick(next, (o) => 0.5 * taste.weightOf(o.key, o.fam), rng).key]++;
  assert.ok(m.metalhead / m.plain > 1.85 && m.metalhead / m.plain < 2.15, `family More ${(m.metalhead / m.plain).toFixed(2)}x`);
});

test("an artist's own choice beats their family's; Dislike leaves things out", () => {
  const taste = makeTaste([row('family', 'metal', 'dislike'), row('artist', 'sleep token', 'more'), row('family', 'rock', 'more'), row('artist', 'nickelback', 'dislike')]);
  assert.equal(taste.allowsArtist('sleep token', 'metal'), true, 'Metal disliked, Sleep Token on More: still plays');
  assert.equal(taste.weightOf('sleep token', 'metal'), DJ.moreWeight);
  assert.equal(taste.allowsArtist('slayer', 'metal'), false);
  assert.equal(taste.weightOf('slayer', 'metal'), 0);
  assert.equal(taste.allowsArtist('nickelback', 'rock'), false, 'artist Dislike beats family More');
  assert.equal(taste.moreSource('foo fighters', 'rock'), 'family');
  assert.equal(taste.moreSource('sleep token', 'metal'), 'artist');
  assert.equal(taste.allowsArtist('anyone', undefined), true);
});

test('a song counts as its main artist: guest spots by a disliked artist still play', () => {
  const taste = makeTaste([row('artist', 'guest', 'dislike')]);
  const fam = () => 'rock';
  // Jellyfin lists ArtistItems in database order: the main artist is the first name in Artists.
  assert.equal(taste.allowsTrack(track('t1', ['Main', 'Guest']), fam), true, 'feature only');
  assert.equal(taste.allowsTrack(track('t2', ['Guest', 'Main']), fam), false, 'disliked main artist');
});

test('a disliked song is found by id, then MusicBrainz recording, then tag key, and the new id is saved', () => {
  const tag = tagKeyOf({ AlbumArtist: 'The Band', Album: 'LP', ParentIndexNumber: 1, IndexNumber: 3, Name: 'Song!' });
  assert.equal(tag, 'band|lp|1|3|song');
  const byRec = row('song', 'old1', 'dislike', { mb_recording: 'rec-1', tag_key: 'x|y|1|1|z' });
  const byTag = row('song', 'old2', 'dislike', { tag_key: tag });
  const saved = [];
  const taste = makeTaste([byRec, byTag], (r, id) => saved.push([r.id, id]));
  assert.equal(taste.dislikedSong({ Id: 'OLD1', Name: 'x' }), byRec, 'by id (case and dashes ignored)');
  // Matching alone never re-keys (a second copy of the recording would flip the id back and forth)...
  assert.equal(taste.dislikedSong({ Id: 'copy1', Name: 'x', ProviderIds: { MusicBrainzRecording: 'REC-1' } }), byRec, 'by recording');
  assert.deepEqual(saved, []);
  // ...only when the caller knows the old id is gone (rekey).
  assert.equal(taste.dislikedSong({ Id: 'new1', Name: 'x', ProviderIds: { MusicBrainzRecording: 'REC-1' } }, true), byRec, 'by recording');
  assert.equal(taste.dislikedSong({ Id: 'new2', Name: 'Song!', AlbumArtist: 'The Band', Album: 'LP', ParentIndexNumber: 1, IndexNumber: 3 }, true), byTag, 'by tag key');
  assert.deepEqual(saved, [[byRec.id, 'new1'], [byTag.id, 'new2']]);
  assert.equal(taste.dislikedSong({ Id: 'other', Name: 'Song!', AlbumArtist: 'The Band', Album: 'LP', ParentIndexNumber: 1, IndexNumber: 4 }), undefined);
  // A favorite doesn't override a Dislike.
  assert.equal(taste.allowsTrack({ Id: 'new1', Name: 'x', Artists: ['A'], UserData: { IsFavorite: true } }, () => undefined), false);
});

test('artistKey: names with no Latin letters get their own key, not ""', () => {
  assert.equal(artistKey('坂本龍一'), '坂本龍一');
  assert.notEqual(artistKey('方大同'), artistKey('坂本龍一'));
  assert.equal(artistKey('The Beatles'), 'beatles');
  assert.equal(artistKey('Björk'), 'bjork');
  assert.equal(tagKeyOf({ AlbumArtist: 'BTS', Album: '화양연화', ParentIndexNumber: 1, IndexNumber: 1, Name: '불타오르네' }), 'bts|화양연화|1|1|불타오르네');
});

test('deeper cuts: one of the most played, one rarely or never played', () => {
  const rng = seededRandom('cuts');
  const pool = [50, 40, 30, 20, 3, 2, 1, 0, 0].map((p, i) => ({ id: `s${i}`, p }));
  for (let i = 0; i < 200; i++) {
    const [a, b] = pickArtistSongs(pool, 2, (t) => t.p, rng);
    assert.ok(a.p >= 3, `first is one of the ${DJ.familiarSongPool} most played (${a.p})`);
    assert.ok(b.p <= DJ.rarelyPlayed, `second is a deeper cut (${b.p})`);
  }
  // Nothing rarely played left: the least played of the rest.
  const [, b] = pickArtistSongs([{ p: 9 }, { p: 8 }, { p: 7 }], 2, (t) => t.p, rng);
  assert.ok(b.p <= 8);
  assert.equal(pickArtistSongs(pool, 1, (t) => t.p, rng).length, 1);
});

const groupsOf = (n, picks = 2) =>
  Array.from({ length: n }, (_, i) => ({ key: `a${i}`, artist: `A${i}`, reason: 'r', picks: Array.from({ length: picks }, (_, j) => ({ id: `a${i}-${j}`, a: `a${i}` })) }));
const gapsOf = (artists) => {
  const seen = new Map();
  const gaps = [];
  artists.forEach((a, i) => {
    if (seen.has(a)) gaps.push(i - seen.get(a) - 1);
    seen.set(a, i);
  });
  return gaps;
};

test('spacing: at least 6 songs between an artist\'s two songs, a varying gap, never A, B, A', () => {
  const allGaps = new Set();
  for (let run = 0; run < 20; run++) {
    const { tracks, segments } = scheduleSet(groupsOf(25), { rng: seededRandom(`space${run}`) });
    assert.equal(tracks.length, DJ.setLength);
    const artists = tracks.map((t) => t.a);
    const counts = artists.reduce((m, a) => m.set(a, (m.get(a) ?? 0) + 1), new Map());
    assert.ok([...counts.values()].every((c) => c <= 2));
    for (let i = 2; i < artists.length; i++) assert.notEqual(artists[i], artists[i - 2], 'A, B, A');
    for (let i = 1; i < artists.length; i++) assert.notEqual(artists[i], artists[i - 1]);
    const gaps = gapsOf(artists);
    assert.ok(gaps.every((g) => g >= DJ.minGap), `gaps ${gaps}`);
    gaps.forEach((g) => allGaps.add(g));
    assert.equal(segments.length, counts.size);
    segments.forEach((s) => assert.equal(artists.indexOf(`a${s.artist.slice(1)}`), s.start));
  }
  assert.ok(allGaps.size >= 3, `gaps vary: ${[...allGaps]}`);
});

test('spacing when short: second songs are dropped rather than squeezed in', () => {
  const four = scheduleSet(groupsOf(4), { rng: seededRandom('short') });
  assert.equal(four.tracks.length, 4, 'four artists: no room for any second song');
  const eight = scheduleSet(groupsOf(8), { rng: seededRandom('eight') });
  const gaps = gapsOf(eight.tracks.map((t) => t.a));
  assert.ok(eight.tracks.length > 8, 'with eight artists some second songs fit');
  assert.ok(gaps.every((g) => g >= DJ.minGap), `gaps ${gaps}`);
});

test('genre stretches: 6 to 12 songs, varying; inside a short stretch second songs still keep at least 6 between, gaps vary', () => {
  const rng = seededRandom('runs');
  const lengths = new Set(Array.from({ length: 200 }, () => runLength(rng)));
  assert.deepEqual([...lengths].sort((a, b) => a - b), DJ.runSongs);
  const allGaps = new Set();
  let seconds = 0;
  for (let run = 0; run < 40; run++) {
    const { tracks } = scheduleSet(groupsOf(10), { length: 12, rng: seededRandom(`stretch${run}`) });
    assert.equal(tracks.length, 12);
    const gaps = gapsOf(tracks.map((t) => t.a));
    assert.ok(gaps.every((g) => g >= DJ.minGap), `gaps ${gaps}`);
    seconds += gaps.length;
    gaps.forEach((g) => allGaps.add(g));
  }
  assert.ok(seconds > 20, `${seconds} second songs fit in 40 stretches of 12`);
  assert.ok(allGaps.size >= 3, `gaps vary: ${[...allGaps]}`);
  // Too short for any second song (6 songs): firsts only, never squeezed.
  const six = scheduleSet(groupsOf(10), { length: 6, rng: seededRandom('six') });
  assert.equal(new Set(six.tracks.map((t) => t.a)).size, 6);
});

test('a new stretch opens with the song that sounds closest to the one before it', () => {
  const groups = [0, 5, 9, 2].map((s, i) => ({ key: `a${i}`, artist: `A${i}`, reason: 'r', picks: [{ id: `a${i}`, s }] }));
  const o = { length: 4, soundOf: (t) => Float64Array.of(t.s), distance: (a, b) => Math.abs(a[0] - b[0]) };
  assert.equal(scheduleSet(groups, { ...o, rng: seededRandom('a'), after: { s: 9 } }).tracks[0].s, 9);
  assert.equal(scheduleSet(groups, { ...o, rng: seededRandom('a'), after: { s: 1 } }).tracks[0].s, 0);
});

test('spacing still weaves by sound: the closest-sounding song comes next', () => {
  // Two sounds; with every song analysed, songs of the same sound stay together.
  const groups = Array.from({ length: 12 }, (_, i) => ({ key: `a${i}`, artist: `A${i}`, reason: 'r', picks: [{ id: `a${i}`, s: i % 2 }] }));
  const { tracks } = scheduleSet(groups, { rng: seededRandom('w'), soundOf: (t) => Float64Array.of(t.s * 10), distance: (a, b) => Math.abs(a[0] - b[0]) });
  const switches = tracks.slice(1).filter((t, i) => t.s !== tracks[i].s).length;
  assert.ok(switches <= 3, `switched sound ${switches} times`);
});

test('moods: Chill is the calmest, Upbeat the liveliest, unmeasured songs only in Any, widening reaches the nearest', () => {
  assert.equal(fitsMood(undefined, 'any'), true);
  assert.equal(fitsMood(undefined, 'chill'), false);
  assert.equal(fitsMood(undefined, 'upbeat', 99), false, 'not even when widened');
  assert.equal(fitsMood(0.1, 'chill'), true);
  assert.equal(fitsMood(0.9, 'chill'), false);
  assert.equal(fitsMood(0.9, 'upbeat'), true);
  assert.equal(fitsMood(0.5, 'upbeat'), false);
  assert.equal(fitsMood(0.5, 'upbeat', 1), true, 'one step wider takes the next-liveliest');
  assert.equal(fitsMood(0.05, 'upbeat', DJ.mood.widenSteps.length - 1), true, 'fully widened: every measured song');
  assert.equal(widenedForMood(0.5, 'upbeat'), true);
  assert.equal(widenedForMood(0.7, 'upbeat'), false);
});

// ---- Less ----

test('a disliked family leaves out its artists on Less, while its artists on More still play (owner, Dec 18)', () => {
  const taste = makeTaste([row('family', 'hiphop', 'dislike'), row('artist', 'drake', 'less'), row('artist', 'post malone', 'more'), row('artist', 'logic', 'dislike')]);
  assert.equal(taste.allowsArtist('drake', 'hiphop'), false, 'Less does not beat a disliked family');
  assert.equal(taste.weightOf('drake', 'hiphop'), 0);
  assert.equal(taste.allowsArtist('post malone', 'hiphop'), true, 'More still beats a disliked family');
  assert.equal(taste.weightOf('post malone', 'hiphop'), DJ.moreWeight);
  assert.equal(taste.allowsArtist('key glock', 'hiphop'), false, 'no choice: the family decides');
  assert.equal(taste.allowsArtist('logic', 'hiphop'), false);
  assert.equal(taste.allowsArtist('drake', 'pop'), true, 'Less in a family that is not disliked still plays');
  assert.equal(taste.weightOf('drake', 'pop'), DJ.lessWeight);
});

test('Less: about half as often as Normal; the artist\'s own choice beats the family\'s; never "You asked for more"', () => {
  assert.equal(DJ.lessWeight, 0.5);
  const taste = makeTaste([row('family', 'metal', 'less'), row('artist', 'sleep token', 'more'), row('artist', 'quiet one', 'less'), row('family', 'rock', 'more')]);
  assert.equal(taste.weightOf('metalhead', 'metal'), DJ.lessWeight, 'a family on Less lowers its artists');
  assert.equal(taste.weightOf('sleep token', 'metal'), DJ.moreWeight, 'Sleep Token on More beats Metal on Less');
  assert.equal(taste.weightOf('quiet one', 'rock'), DJ.lessWeight, 'an artist on Less beats a family on More');
  assert.equal(taste.weightOf('plain', 'pop'), 1);
  assert.equal(taste.allowsArtist('metalhead', 'metal'), true, 'Less still plays');
  assert.equal(taste.moreSource('quiet one', 'rock'), undefined, 'no "You asked for more" for Less');
  assert.equal(taste.moreSource('metalhead', 'metal'), undefined);
  // Mixes and Discover never start from Less (theirs or their family's); More in a Less family can.
  assert.equal(taste.seedsMixes('metalhead', 'metal'), false);
  assert.equal(taste.seedsMixes('quiet one', 'rock'), false);
  assert.equal(taste.seedsMixes('sleep token', 'metal'), true);
  assert.equal(taste.seedsMixes('plain', 'pop'), true);
  // As a favourite and as the next artist (dj.ts weighs by weightOf): Normal comes up about twice as often.
  const rng = seededRandom('less');
  const n = { metalhead: 0, plain: 0 };
  for (let i = 0; i < 6000; i++) n[weightedPick([{ k: 'metalhead', f: 'metal' }, { k: 'plain', f: 'pop' }], (x) => taste.weightOf(x.k, x.f), rng).k]++;
  const ratio = n.plain / n.metalhead;
  assert.ok(ratio > 1.8 && ratio < 2.2, `${ratio.toFixed(2)}x`);
});

test('Less in pools (mixes, Discover, radio): songs kept about half the time; a Less song too; Dislike still 0', () => {
  const fam = (k) => ({ 'metal 01': 'metal', 'pop 01': 'pop', 'sleep token': 'metal' })[k];
  const taste = makeTaste([row('family', 'metal', 'less'), row('artist', 'sleep token', 'more'), row('song', 'lesssong', 'less'), row('song', 'gone', 'dislike')]);
  const metal = track('m1', ['Metal 01']);
  const pop = track('p1', ['Pop 01']);
  const st = track('s1', ['Sleep Token']);
  const lessSong = track('lesssong', ['Pop 01']);
  const lessBoth = track('lesssong', ['Metal 01']);
  assert.equal(taste.trackWeight(metal, fam), 0.5);
  assert.equal(taste.trackWeight(pop, fam), 1);
  assert.equal(taste.trackWeight(st, fam), 1, 'More doesn\'t go above 1 in a pool');
  assert.equal(taste.trackWeight(lessSong, fam), 0.5, 'a song on Less');
  assert.equal(taste.trackWeight(lessBoth, fam), 0.25, 'a Less song by a Less artist');
  assert.equal(taste.trackWeight(lessSong, fam, false), 0.5, 'the DJ: only the song\'s own Less');
  assert.equal(taste.trackWeight(metal, fam, false), 1, 'the DJ weighs the artist elsewhere');
  assert.equal(taste.trackWeight(track('gone', ['Pop 01']), fam), 0);
  const rng = seededRandom('pool');
  let kept = 0;
  for (let i = 0; i < 4000; i++) if (taste.keepTrack(metal, fam, rng)) kept++;
  assert.ok(kept > 1850 && kept < 2150, `${kept} of 4000 kept`);
  let calls = 0;
  taste.keepTrack(pop, fam, () => (calls++, 0.99));
  assert.equal(calls, 0, 'Normal songs draw no random number (mixes stay the same as before for them)');
});

test('Other is never choosable: a stored choice for it is ignored', () => {
  const taste = makeTaste([row('family', 'other', 'dislike'), row('family', 'metal', 'dislike')]);
  assert.equal(taste.familyChoice('other'), undefined);
  assert.equal(taste.allowsArtist('weird', 'other'), true);
  assert.equal(taste.weightOf('weird', 'other'), 1);
  assert.equal(taste.allowsArtist('metalhead', 'metal'), false);
  assert.ok(!taste.rows.some((r) => r.key === 'other'));
});

// ---- Combined artist names ----

const names = await import('../src/names.ts');
const { splitArtistName, makeArtistResolver, isSingleName } = names;

test('combined artist names split only into known artists; real band names stay whole', () => {
  const known = new Set(['2Pac', 'Above The Law', 'K-Ci', 'Earth, Wind & Fire', 'Simon & Garfunkel', 'Avril Lavigne', 'Yellowcard', 'bbno$', 'Yung Gravy', 'The Emotions', 'Tyler, The Creator', 'Kali Uchis', 'Lil Nas X'].map(artistKey));
  const isKnown = (k) => known.has(k);
  const split = (n) => splitArtistName(n, isKnown);
  assert.deepEqual(split('2Pac / Above The Law'), ['2pac', 'above the law']);
  assert.deepEqual(split('2Pac / K-Ci / Joel Hailey'), ['2pac', 'k ci'], 'unknown parts are dropped');
  assert.deepEqual(split('Avril Lavigne & Yellowcard Feat. Avril Lavigne'), ['avril lavigne', 'yellowcard'], 'each once');
  assert.deepEqual(split('bbno$, Yung Gravy'), ['bbno', 'yung gravy']);
  assert.deepEqual(split('Earth, Wind & Fire'), ['earth wind and fire'], 'a known band stays whole');
  assert.deepEqual(split('Simon & Garfunkel'), ['simon and garfunkel']);
  assert.deepEqual(split('Earth, Wind & Fire feat. The Emotions'), ['earth wind and fire', 'emotions'], 'the longest known run wins');
  assert.deepEqual(split('Tyler, The Creator (feat. Kali Uchis)'), ['tyler the creator', 'kali uchis']);
  assert.deepEqual(split('2Pac ft. Above The Law'), ['2pac', 'above the law']);
  assert.deepEqual(split('2pac FEATURING above the law'), ['2pac', 'above the law'], 'case-insensitive');
  assert.deepEqual(split('2Pac x Above The Law'), ['2pac', 'above the law']);
  assert.deepEqual(split('2Pac with Above The Law'), ['2pac', 'above the law']);
  assert.deepEqual(split('2Pac; Above The Law'), ['2pac', 'above the law']);
  assert.deepEqual(split('2Pac and Above The Law'), ['2pac', 'above the law']);
  assert.deepEqual(split('Lil Nas X'), ['lil nas x']);
  assert.deepEqual(split('bbno$,Yung Gravy'), ['bbno', 'yung gravy'], 'a comma with no space after it splits too');
  assert.deepEqual(split('2Pac,Joel Hailey,K-Ci'), ['2pac', 'k ci']);
  assert.deepEqual(split('Earth,Wind & Fire'), ['earth wind and fire'], 'a known band without the space still stays whole');
  assert.equal(isSingleName('Kanye West,Labrinth'), false, 'a no-space comma credit is not one artist');
  assert.deepEqual(split('Foo / Bar'), [], 'nobody known: dropped');
  assert.deepEqual(split('Unknown Band'), []);
  assert.deepEqual(split('Earth, Wind & Fire'.replace('Fire', 'Water')), [], 'a lookalike of a band never splits into nonsense');
});

test('collaboration album artists: the first part an artist here makes it a collaboration, not an artist', () => {
  const { knownArtists, collabLeadOf } = names;
  const singles = new Set(['Willie Nelson', 'Tim McGraw', 'Busta Rhymes', 'Selena Gomez', 'YUNGBLUD', 'Oliver Sykes', 'Merle Haggard', 'Tom Petty'].map(artistKey));
  const lead = (n) => collabLeadOf(n, (k) => singles.has(k));
  assert.equal(lead('Willie Nelson & Merle Haggard'), 'willie nelson');
  assert.equal(lead('Willie Nelson & Asleep at the Wheel'), 'willie nelson');
  assert.equal(lead('Tim McGraw & Faith Hill'), 'tim mcgraw');
  assert.equal(lead('Busta Rhymes & J Dilla'), 'busta rhymes');
  assert.equal(lead('Selena Gomez & benny blanco'), 'selena gomez');
  assert.equal(lead('YUNGBLUD feat. Oliver Sykes'), 'yungblud');
  for (const band of ['Prince Daddy & The Hyena', 'Earth, Wind & Fire', 'Simon & Garfunkel', 'Hootie & the Blowfish', 'AC/DC', 'Radiohead']) assert.equal(lead(band), undefined, band);
  assert.equal(lead('Tom Petty & The Heartbreakers'), 'tom petty', 'judgment call: with solo Tom Petty albums, the band counts as his');

  // End to end: album artists (joined or separate entries) and track artists.
  const ref = (Name) => ({ Id: `id-${artistKey(Name)}`, Name });
  const album = ['Willie Nelson', 'Willie Nelson & Merle Haggard', 'Willie Nelson & Asleep at the Wheel', 'Tim McGraw & Faith Hill', 'Busta Rhymes & J Dilla',
    'Selena Gomez & benny blanco', 'YUNGBLUD feat. Oliver Sykes', 'Prince Daddy & The Hyena', 'Earth, Wind & Fire', 'Simon & Garfunkel', 'Tim McGraw', 'Faith Hill', 'Various Artists'].map(ref);
  const track = ['Busta Rhymes', 'Selena Gomez', 'benny blanco', 'YUNGBLUD', 'Oliver Sykes', 'Busta Rhymes & J Dilla', 'Merle Haggard'].map(ref);
  const { known, collabs } = knownArtists(album, track);
  assert.deepEqual([...known.keys()].sort(), ['benny blanco', 'busta rhymes', 'earth wind and fire', 'faith hill', 'merle haggard', 'oliver sykes', 'prince daddy and the hyena', 'selena gomez', 'simon and garfunkel', 'tim mcgraw', 'willie nelson', 'yungblud']);
  assert.equal(collabs.size, 6);
  const r = makeArtistResolver(known);
  assert.deepEqual(r.keysOf('Willie Nelson & Merle Haggard'), ['willie nelson', 'merle haggard'], 'other known artists credited too');
  assert.equal(r.mainKeyOf('Willie Nelson & Asleep at the Wheel'), 'willie nelson');
  assert.equal(r.mainKeyOf('Tim McGraw & Faith Hill'), 'tim mcgraw');
  assert.equal(r.mainKeyOf('Busta Rhymes & J Dilla'), 'busta rhymes');
  assert.deepEqual(r.keysOf('Selena Gomez & benny blanco'), ['selena gomez', 'benny blanco']);
  assert.equal(r.mainKeyOf('YUNGBLUD feat. Oliver Sykes'), 'yungblud');
  assert.deepEqual(r.keysOf('Prince Daddy & The Hyena'), ['prince daddy and the hyena'], 'a band stays whole');
  assert.equal(r.mainKeyOf('Earth, Wind & Fire'), 'earth wind and fire');
  // No album artists (the list couldn't be read): nothing known, as before.
  assert.equal(knownArtists([], track).known.size, 0);
});

test('single names: no artist separator in them', () => {
  for (const n of ['Radiohead', 'Lil Nas X', 'AC/DC'.replace('/', ''), 'Sigur Rós', 'Florence + the Machine']) assert.equal(isSingleName(n), true, n);
  for (const n of ['2Pac / Above The Law', 'bbno$, Yung Gravy', 'Foo & Bar', 'Foo feat. Bar', 'Foo (ft. Bar)', 'Foo x Bar', 'Foo; Bar', '']) assert.equal(isSingleName(n), false, n);
});

test('a song\'s main artist: the first known artist in its first credit; guests never become main', () => {
  const lib = new Map([['2Pac', 'lib-2pac'], ['Above The Law', 'lib-atl'], ['Radiohead', 'lib-rh']].map(([n, id]) => [artistKey(n), { Id: id, Name: n }]));
  const r = makeArtistResolver(lib);
  assert.deepEqual(r.mainOf({ Artists: ['2Pac / Above The Law'], ArtistItems: [{ Name: '2Pac / Above The Law', Id: 'combo' }] }), { Id: 'lib-2pac', Name: '2Pac' });
  assert.deepEqual(r.mainOf({ Artists: ['2Pac / Above The Law', '2Pac'], ArtistItems: [{ Name: '2Pac', Id: 'own' }, { Name: '2Pac / Above The Law', Id: 'combo' }] }), { Id: 'own', Name: '2Pac' }, 'the song\'s own entry when it has one');
  assert.deepEqual(r.mainOf({ Artists: ['Guest Singer', 'Radiohead'], ArtistItems: [{ Name: 'Radiohead', Id: 'rh' }, { Name: 'Guest Singer', Id: 'gs' }] }), { Name: 'Guest Singer', Id: 'gs' }, 'an unknown first credit stays main');
  // Disliking 2Pac leaves out "2Pac / Above The Law" songs; Above The Law's own songs still play.
  const taste = makeTaste([row('artist', '2pac', 'dislike')], undefined, r);
  assert.equal(taste.allowsTrack(track('c', ['2Pac / Above The Law']), () => undefined), false);
  assert.equal(taste.allowsTrack(track('a', ['Above The Law']), () => undefined), true);
  assert.equal(taste.allowsTrack(track('f', ['Above The Law / 2Pac']), () => undefined), true, 'the first known artist is the main one');
  // "feat." / "ft." / "featuring" / "with" introduce guests: never the main artist.
  assert.equal(r.mainKeyOf('Unknown feat. 2Pac'), undefined);
  assert.deepEqual(r.keysOf('Unknown feat. 2Pac'), ['2pac'], 'still a known artist in the credit');
  assert.deepEqual(r.mainOf({ Artists: ['Unknown feat. 2Pac'], ArtistItems: [{ Name: 'Unknown feat. 2Pac', Id: 'u' }] }), { Name: 'Unknown feat. 2Pac', Id: 'u' }, 'the credit stays main');
  assert.equal(r.mainKeyOf('Unknown / 2Pac (feat. Radiohead)'), '2pac', 'co-credits before the guest count');
  assert.equal(r.mainKeyOf('Unknown with 2Pac'), undefined);
  assert.equal(taste.allowsTrack(track('g', ['Radiohead feat. 2Pac']), () => undefined), true, 'a disliked guest doesn\'t leave the song out');
  // No known artists (the album list couldn't be read): names are themselves, as before.
  const plain = makeArtistResolver(new Map());
  assert.deepEqual(plain.keysOf('2Pac / Above The Law'), ['2pac above the law']);
});
