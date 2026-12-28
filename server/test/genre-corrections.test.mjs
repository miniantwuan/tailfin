// The owner's genre corrections (genre-corrections.json): unit rules, the committed file, and end to end
// through Your music taste, All artists and Library › Genres against a fake Jellyfin (BaseItemDto shapes:
// albums with Genres and GenreItems, songs with Album, AlbumArtists, ArtistItems and UserData).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { register } from 'tsx/esm/api';
import { freePort } from './free-port.mjs';

register();
const gc = await import('../src/genreCorrections.ts');

const quiet = () => {};
const logged = () => {
  const lines = [];
  return { lines, log: (m) => lines.push(m) };
};

// ---- Rules ----

test('an artist correction beats the tags', () => {
  gc.setGenreCorrections(gc.parseGenreCorrections({ artists: { Turnstile: 'punk' } }, quiet));
  const tags = [['Electronic', 'Hardcore Punk'], ['Electronic', 'Hardcore Punk']];
  assert.equal(gc.correctedArtistFamily('Turnstile', tags).key, 'punk');
  assert.equal(gc.correctedArtistFamily('Someone Else', tags).key, 'electronic', 'others still follow their tags');
  assert.equal(gc.correctedAlbumFamily('Turnstile', 'Glow On', ['Electronic']).key, 'punk', 'albums follow the corrected artist');
});

test('an album entry beats the artist entry, which beats the tags', () => {
  gc.setGenreCorrections(
    gc.parseGenreCorrections({ artists: { blackbear: 'hiphop' }, albums: [{ artist: 'blackbear', album: 'Newest Album', family: 'punk' }] }, quiet),
  );
  assert.equal(gc.correctedAlbumFamily('blackbear', 'Newest Album', ['Pop']).key, 'punk');
  assert.equal(gc.correctedAlbumFamily('blackbear', 'Older Album', ['Pop']).key, 'hiphop');
  assert.equal(gc.correctedArtistFamily('blackbear', [['Pop']]).key, 'hiphop', 'the artist as a whole stays hip-hop');
  assert.equal(gc.albumCorrection('Other Artist', 'Newest Album'), undefined, 'album entries are per artist');
});

test('matching ignores case, accents and punctuation', () => {
  gc.setGenreCorrections(
    gc.parseGenreCorrections({ artists: { PRESIDENT: 'indie' }, albums: [{ artist: 'Blackbear', album: 'Newest Album!', family: 'punk' }] }, quiet),
  );
  for (const name of ['President', 'president', 'PRESIDENT.', 'Présidént']) assert.equal(gc.artistCorrection(name)?.key, 'indie', name);
  assert.equal(gc.albumCorrection('BLACKBEAR', 'newest album')?.key, 'punk');
});

test('bad entries are logged and skipped, the rest still load', () => {
  const { lines, log } = logged();
  const c = gc.parseGenreCorrections(
    {
      artists: { Turnstile: 'punk', Nobody: 'shoegaze-core', _note: 'ignored' },
      albums: [
        { artist: 'blackbear', album: '', family: 'punk', _note: 'placeholder' },
        { artist: 'blackbear', album: 'X', family: 'nope' },
        'junk',
        { artist: 'blackbear', album: 'Good', family: 'punk' },
      ],
    },
    log,
  );
  assert.deepEqual([...c.artists.keys()], ['turnstile']);
  assert.equal(c.albums.size, 1);
  assert.equal(lines.length, 4, lines.join('\n'));
  assert.ok(lines.some((l) => /unknown family "shoegaze-core"/.test(l)));
  assert.ok(lines.some((l) => /unknown family "nope"/.test(l)));
  assert.ok(lines.some((l) => /needs "album"/.test(l)), 'the empty placeholder is reported');
});

test('a missing or broken file means no corrections, never a crash', () => {
  const dir = mkdtempSync(join(tmpdir(), 'twuanflix-gc-'));
  const bad = join(dir, 'bad.json');
  writeFileSync(bad, '{ not json');
  for (const file of [join(dir, 'missing.json'), bad]) {
    const { lines, log } = logged();
    const c = gc.loadGenreCorrections(file, log);
    assert.equal(c.artists.size + c.albums.size, 0);
    assert.equal(lines.length, 1);
  }
  const { lines, log } = logged();
  assert.equal(gc.parseGenreCorrections([1, 2], log).artists.size, 0);
  assert.equal(lines.length, 1);
});

test('the committed file loads: Turnstile punk, PRESIDENT indie, blackbear hip-hop', () => {
  const { lines, log } = logged();
  const c = gc.loadGenreCorrections(gc.DEFAULT_CORRECTIONS_FILE, log);
  assert.equal(c.artists.get('turnstile')?.key, 'punk');
  assert.equal(c.artists.get('president')?.key, 'indie');
  assert.equal(c.artists.get('blackbear')?.key, 'hiphop');
  // Only the blackbear album placeholder may be reported (until its name is filled in).
  assert.ok(lines.every((l) => /album entry .*blackbear.*needs "album"/.test(l)), lines.join('\n'));
});

test('aliases: an alias keys as its artist; bad entries are logged and skipped', async () => {
  const names = await import('../src/names.ts');
  const { lines, log } = logged();
  const c = gc.parseGenreCorrections(
    {
      artists: { 'George Strai': 'country' },
      aliases: { "'N Sync": '*NSYNC', 'George Strai': 'George Strait', Empty: '', Same: 'SAME!', Chain: "'N Sync", _note: 'ignored' },
    },
    log,
  );
  assert.deepEqual([...c.aliases.entries()], [['n sync', 'nsync'], ['george strai', 'george strait']]);
  assert.equal(lines.length, 3, lines.join('\n'));
  gc.setGenreCorrections(c);
  assert.equal(names.artistKey("'N Sync"), names.artistKey('*NSYNC'));
  assert.equal(names.artistKey('george strai'), 'george strait');
  assert.equal(names.isAliasName("'N SYNC"), true);
  assert.equal(names.isAliasName('*NSYNC'), false);
  assert.equal(gc.artistCorrection('George Strait')?.key, 'country', 'an entry under the alias counts for the artist');
  gc.setGenreCorrections(gc.parseGenreCorrections({}, quiet));
  assert.equal(names.artistKey("'N Sync"), 'n sync', 'cleared with the corrections');
});

test('the committed file has the owner\'s aliases', () => {
  const c = gc.loadGenreCorrections(gc.DEFAULT_CORRECTIONS_FILE, quiet);
  assert.equal(c.aliases.get('n sync'), 'nsync');
  assert.equal(c.aliases.get('george strai'), 'george strait');
});

// ---- End to end ----

const TOKEN = 'gctok';
const USER = 'c0000001';
let n = 0;
const hid = () => (++n).toString(16).padStart(32, '0');
const genreIds = new Map();
const genreItem = (name) => {
  if (!genreIds.has(name)) genreIds.set(name, hid());
  return { Name: name, Id: genreIds.get(name) };
};
const artists = [];
const albums = [];
const songs = [];
function addAlbum(artistName, albumName, genres, plays = 0) {
  let a = artists.find((x) => x.Name === artistName);
  if (!a) artists.push((a = { Id: hid(), Name: artistName, Type: 'MusicArtist', ImageTags: {} }));
  const ref = { Name: a.Name, Id: a.Id };
  const al = { Id: hid(), Name: albumName, Type: 'MusicAlbum', AlbumArtist: a.Name, AlbumArtists: [ref], Genres: genres, GenreItems: genres.map(genreItem), ImageTags: {} };
  albums.push(al);
  for (let i = 1; i <= 3; i++) {
    songs.push({
      Id: hid(), Name: `${albumName} ${i}`, Type: 'Audio', Album: albumName, AlbumId: al.Id, AlbumArtist: a.Name, AlbumArtists: [ref],
      Artists: [a.Name], ArtistItems: [ref], IndexNumber: i, ParentIndexNumber: 1, RunTimeTicks: 2_000_000_000, Genres: genres,
      GenreItems: genres.map(genreItem), ImageTags: {}, ProviderIds: {}, plays,
    });
  }
}
// Tagged wrong: Turnstile reads as Electronic and PRESIDENT as Hip-Hop by their tags alone.
for (const t of ['Glow On', 'Time & Space', 'Never Enough']) addAlbum('Turnstile', t, ['Electronic', 'Hardcore Punk'], 10);
for (const t of ['P One', 'P Two', 'P Three']) addAlbum('PRESIDENT', t, ['Hip Hop', 'Hard Rock'], 4);
for (const t of ['BB One', 'BB Two', 'BB Three']) addAlbum('blackbear', t, ['Pop'], 2);
addAlbum('blackbear', 'BB Newest', ['Pop'], 3);
for (const t of ['R One', 'R Two', 'R Three']) addAlbum('Rap Guy', t, ['Hip Hop'], 1);
for (const t of ['E One', 'E Two', 'E Three']) addAlbum('Synth Guy', t, ['Electronic'], 0);

let up, server, base;
before(async () => {
  up = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const q = u.searchParams;
    const send = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.headers.authorization?.match(/Token="(.*)"/)?.[1] !== TOKEN) return send({}, 401);
    if (u.pathname === '/Users/Me') return send({ Id: USER, Name: 'gc', Policy: { IsAdministrator: false } });
    if (u.pathname === '/Artists') return send({ Items: artists });
    if (u.pathname !== '/Items') return send({}, 404);
    if (q.get('IncludeItemTypes') === 'MusicAlbum') {
      const start = Number(q.get('StartIndex') ?? 0);
      return send({ Items: albums.slice(start, start + Number(q.get('Limit') ?? albums.length)), TotalRecordCount: albums.length });
    }
    let list = songs.map(({ plays, ...s }) => ({ ...s, UserData: { PlayCount: plays, Played: plays > 0, IsFavorite: false } }));
    if (q.get('Filters') === 'IsPlayed') list = list.filter((s) => s.UserData.Played);
    if (q.get('Filters') === 'IsFavorite') list = list.filter((s) => s.UserData.IsFavorite);
    send({ Items: list.slice(0, Number(q.get('Limit') ?? 1e9)) });
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const dir = mkdtempSync(join(tmpdir(), 'twuanflix-gc-'));
  const file = join(dir, 'genre-corrections.json');
  writeFileSync(file, JSON.stringify({
    artists: { turnstile: 'punk', President: 'indie', BLACKBEAR: 'hiphop' },
    albums: [{ artist: 'blackbear', album: 'bb newest', family: 'punk' }],
  }));
  const port = await freePort();
  server = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    env: { ...process.env, PORT: String(port), DATA_DIR: dir, LOG_LEVEL: 'silent', JELLYFIN_URL: `http://127.0.0.1:${up.address().port}`, GENRE_CORRECTIONS_FILE: file, LASTFM_API_KEY: '', MUSICBRAINZ_URL: 'http://127.0.0.1:9', LISTENBRAINZ_URL: 'http://127.0.0.1:9', LISTENBRAINZ_LABS_URL: 'http://127.0.0.1:9' },
    stdio: 'inherit',
  });
  base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/api/health')).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Twuanflix server did not start');
});
after(() => { server?.kill(); up?.close(); });

const api = async (path) => {
  const res = await fetch(base + path, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(res.status, 200, path);
  return res.json();
};

test('Your music taste: Turnstile is Punk & Hardcore, PRESIDENT Alternative & Indie, blackbear Hip-Hop', async () => {
  const body = await api('/api/taste');
  const fam = (name) => body.artists.find((a) => a.name === name)?.family?.key;
  assert.equal(fam('Turnstile'), 'punk');
  assert.equal(fam('PRESIDENT'), 'indie');
  assert.equal(fam('blackbear'), 'hiphop');
  const plays = Object.fromEntries(body.genres.map((g) => [g.key, g.plays]));
  // Turnstile 9 songs × 10, plus blackbear's newest album (its own entry) 3 × 3.
  assert.equal(plays.punk, 90 + 9);
  assert.equal(plays.indie, 9 * 4);
  assert.equal(plays.hiphop, 9 * 2 + 9 * 1);
  assert.equal(plays.electronic, undefined, 'no plays counted as Electronic');
  assert.equal(body.genres.find((g) => g.key === 'punk').name, 'Punk & Hardcore');
});

test('All artists: each corrected artist in its corrected section', async () => {
  const { sections } = await api('/api/taste/artists');
  const where = (name) => sections.find((s) => s.artists.some((a) => a.name === name))?.key;
  assert.equal(where('Turnstile'), 'punk');
  assert.equal(where('PRESIDENT'), 'indie');
  assert.equal(where('blackbear'), 'hiphop');
  assert.equal(where('Synth Guy'), 'electronic');
});

test('Library › Genres: corrected albums land in the corrected family, genre ids stay that family\'s own', async () => {
  const { families } = await api('/api/music/genre-families');
  const by = Object.fromEntries(families.map((f) => [f.key, f]));
  const names = (k) => by[k].albums.map((a) => a.Name).sort();
  assert.deepEqual(names('punk'), ['BB Newest', 'Glow On', 'Never Enough', 'Time & Space']);
  assert.deepEqual(names('indie'), ['P One', 'P Three', 'P Two']);
  assert.deepEqual(names('hiphop'), ['BB One', 'BB Three', 'BB Two', 'R One', 'R Three', 'R Two']);
  assert.deepEqual(names('electronic'), ['E One', 'E Three', 'E Two'], 'Turnstile left Electronic');
  assert.deepEqual(by.punk.artists.map((a) => a.Name).sort(), ['Turnstile', 'blackbear']);
  // Genre radio also fetches by these ids: only tags in the family itself, never Turnstile's "Electronic".
  assert.deepEqual(by.punk.genreIds, [genreIds.get('Hardcore Punk')]);
  assert.deepEqual(by.hiphop.genreIds, [genreIds.get('Hip Hop')]);
  assert.deepEqual(by.electronic.genreIds, [genreIds.get('Electronic')]);
});
