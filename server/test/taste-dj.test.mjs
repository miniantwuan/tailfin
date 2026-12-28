// Your music taste and the DJ's rules, end to end: the real Twuanflix server against a fake Jellyfin
// (BaseItemDto shapes: UserData per user, ProviderIds only with Fields=ProviderIds, ArtistItems in
// database order, ArtistIds matching album artists too, album genres built from their songs) and a fake
// Last.fm. DJ_RANDOM_SEED makes every set repeatable. Sound measurements go in through /hooks/analysis.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { register } from 'tsx/esm/api';
import { freePort } from './free-port.mjs';

register();
const { familyKey } = await import('../src/genres.ts');

const LIB_TOKEN = 'l'.repeat(40);
const DJ_RUN_SONGS = [6, 8, 10, 12]; // src/djPlan.ts DJ.runSongs
let n = 0;
const hid = () => (++n).toString(16).padStart(32, '0');
const uuid = () => `${hid().slice(0, 8)}-0000-4000-8000-${hid().slice(-12)}`;
const pad = (i) => String(i).padStart(2, '0');

// ---- The library ----
const artists = [];
const songs = [];
const ref = (a) => ({ Name: a.Name, Id: a.Id });
function addArtist(Name, genre, count, { recordings = true } = {}) {
  const a = { Id: hid(), Name, Type: 'MusicArtist', ImageTags: { Primary: `img${n}` }, ProviderIds: { MusicBrainzArtist: uuid() }, genre };
  artists.push(a);
  const albumId = hid();
  for (let i = 1; i <= count; i++) {
    songs.push({
      Id: hid(), Name: `${Name} song ${i}`, Type: 'Audio', Album: `${Name} LP`, AlbumId: albumId, AlbumPrimaryImageTag: 'tag',
      AlbumArtist: Name, AlbumArtists: [ref(a)], Artists: [Name], ArtistItems: [ref(a)], IndexNumber: i, ParentIndexNumber: 1,
      RunTimeTicks: 2_000_000_000, ImageTags: {}, Genres: [genre], ProviderIds: recordings ? { MusicBrainzRecording: uuid() } : {},
    });
  }
  return a;
}
const family = (prefix, genre, count = 14, songsEach = 6) => Array.from({ length: count }, (_, i) => addArtist(`${prefix} ${pad(i + 1)}`, genre, songsEach, { recordings: prefix !== 'Rock' || i < 9 }));
const metal = family('Metal', 'Heavy Metal');
const rock = family('Rock', 'Hard Rock');
const rap = family('Rap', 'Hip Hop');
const calm = family('Calm', 'Ambient');
const sleepToken = addArtist('Sleep Token', 'Heavy Metal', 12);
const shifty = addArtist('Shifty', 'Hard Rock', 6);
const dubA = addArtist('Dub A', 'Reggae', 60);
const dubB = addArtist('Dub B', 'Reggae', 60);
const jazzP = addArtist('Jazz P', 'Jazz', 6);
const jazzQ = addArtist('Jazz Q', 'Jazz', 6);
const jazz = family('Jazz', 'Jazz', 70, 3); // enough that four sets in a week never run short
const folk = family('Folk', 'Country', 25, 3);
const songsOf = (a) => songs.filter((s) => s.Artists[0] === a.Name);
const named = (name) => songs.find((s) => s.Name === name);
// Guest spots: a Rap 03 song featuring Rock 01 (listed first, database order), and a Rock 01 song featuring Rap 04.
const guestSong = { ...songsOf(rap[2])[0], Id: hid(), Name: 'Rap 03 feat. Rock 01', IndexNumber: 20, Artists: ['Rap 03', 'Rock 01'], ArtistItems: [ref(rock[0]), ref(rap[2])], ProviderIds: {} };
const rockMain = { ...songsOf(rock[0])[0], Id: hid(), Name: 'Rock 01 feat. Rap 04', IndexNumber: 20, Artists: ['Rock 01', 'Rap 04'], ArtistItems: [ref(rap[3]), ref(rock[0])], ProviderIds: {} };
songs.push(guestSong, rockMain);
// Combined credits Jellyfin didn't split: songs whose one artist tag names several artists. 2Pac and Above
// The Law are album artists; "Foo / Bar" names nobody in the library; "Earth, Wind & Fire" is one band.
const tupac = addArtist('2Pac', 'Gangsta Rap', 8);
const atl = addArtist('Above The Law', 'G-Funk', 4);
const ewf = addArtist('Earth, Wind & Fire', 'Soul', 4);
const combo = { Id: hid(), Name: '2Pac / Above The Law', Type: 'MusicArtist', ImageTags: {}, ProviderIds: {}, genre: 'Gangsta Rap' };
const fooBar = { Id: hid(), Name: 'Foo / Bar', Type: 'MusicArtist', ImageTags: {}, ProviderIds: {}, genre: 'Gangsta Rap' };
artists.push(combo, fooBar);
const comboSongs = [1, 2, 3, 4].map((i) => ({
  ...songsOf(tupac)[0], Id: hid(), Name: `2Pac and ATL ${i}`, IndexNumber: 30 + i, Artists: [combo.Name], ArtistItems: [ref(combo)], ProviderIds: {},
}));
const fooSong = { ...songsOf(tupac)[0], Id: hid(), Name: 'Foo Bar jam', IndexNumber: 40, Artists: [fooBar.Name], ArtistItems: [ref(fooBar)], ProviderIds: {} };
songs.push(...comboSongs, fooSong);
// Artists with no album of their own: a guest (listed as a second artist, as Jellyfin lists a multi-value
// tag) and a singer only on a "Various Artists" compilation. Jellyfin's /Artists has them; /Artists/AlbumArtists doesn't.
const nateDogg = { Id: hid(), Name: 'Nate Dogg', Type: 'MusicArtist', ImageTags: {}, ProviderIds: {}, genre: 'G-Funk' };
const compSinger = { Id: hid(), Name: 'Comp Singer', Type: 'MusicArtist', ImageTags: {}, ProviderIds: {}, genre: 'Soul' };
const various = { Id: hid(), Name: 'Various Artists', Type: 'MusicArtist', ImageTags: {}, ProviderIds: {}, genre: 'Soul' };
artists.push(nateDogg, compSinger, various);
const nateGuest = { ...songsOf(atl)[0], Id: hid(), Name: 'ATL feat. Nate Dogg', IndexNumber: 50, Artists: ['Above The Law', 'Nate Dogg'], ArtistItems: [ref(atl), ref(nateDogg)], ProviderIds: {} };
const compSong = {
  ...songsOf(ewf)[0], Id: hid(), Name: 'Comp Singer on a compilation', Album: 'Soul Hits', AlbumId: hid(), AlbumArtist: 'Various Artists',
  AlbumArtists: [ref(various)], Artists: ['Comp Singer'], ArtistItems: [ref(compSinger)], ProviderIds: {},
};
songs.push(nateGuest, compSong);
// Collaboration albums (owner's library): Jellyfin may list the album artist as one joined name (a
// MusicArtist item of its own) or as separate entries. Willie Nelson and Tim McGraw have albums of their
// own; Prince Daddy & The Hyena is one band ("Prince Daddy" isn't an artist here).
const willie = addArtist('Willie Nelson', 'Classical', 2);
const collabAlbum = (Name, genre, count) => {
  const a = { Id: hid(), Name, Type: 'MusicArtist', ImageTags: {}, ProviderIds: {}, genre };
  artists.push(a);
  const albumId = hid();
  for (let i = 1; i <= count; i++) {
    songs.push({
      Id: hid(), Name: `${Name} song ${i}`, Type: 'Audio', Album: `${Name} LP`, AlbumId: albumId, AlbumPrimaryImageTag: 'tag',
      AlbumArtist: Name, AlbumArtists: [ref(a)], Artists: [Name], ArtistItems: [ref(a)], IndexNumber: i, ParentIndexNumber: 1,
      RunTimeTicks: 2_000_000_000, ImageTags: {}, Genres: [genre], ProviderIds: {},
    });
  }
  return a;
};
const willieMerle = collabAlbum('Willie Nelson & Merle Haggard', 'Teen Pop', 3);
collabAlbum('Willie Nelson & Asleep at the Wheel', 'Teen Pop', 3);
addArtist('Prince Daddy & The Hyena', 'Emo', 3);
const timMcGraw = addArtist('Tim McGraw', 'Teen Pop', 2);
const faithHill = { Id: hid(), Name: 'Faith Hill', Type: 'MusicArtist', ImageTags: {}, ProviderIds: {}, genre: 'Teen Pop' };
artists.push(faithHill);
const duetAlbum = hid();
songs.push(...[1, 2].map((i) => ({
  ...songsOf(timMcGraw)[0], Id: hid(), Name: `Duet ${i}`, Album: 'The Rest of Our Life', AlbumId: duetAlbum, AlbumArtist: 'Tim McGraw',
  AlbumArtists: [ref(timMcGraw), ref(faithHill)], Artists: ['Tim McGraw', 'Faith Hill'], ArtistItems: [ref(timMcGraw), ref(faithHill)], IndexNumber: i,
})));
// Owner screenshots (All artists): joined credits whose first artist is a one-name artist here, arriving
// as album artists (one joined MusicArtist item) or as track artists. Drake, Kanye West, Selena Gomez
// have albums; Kendrick Lamar and Busta Rhymes are only one-name track artists (on a compilation).
const drake = addArtist('Drake', 'Chamber Music', 2);
addArtist('Kanye West', 'Chamber Music', 2);
addArtist('Selena Gomez', 'Chamber Music', 2);
const vaComp = { Id: hid(), Name: 'Various Artists', Type: 'MusicArtist', ImageTags: {}, ProviderIds: {}, genre: 'Chamber Music' };
const joinedItem = (Name) => {
  const a = { Id: hid(), Name, Type: 'MusicArtist', ImageTags: {}, ProviderIds: {}, genre: 'Chamber Music' };
  artists.push(a);
  return a;
};
const screenshotAlbum = (Name) => {
  const a = joinedItem(Name);
  const albumId = hid();
  songs.push({
    Id: hid(), Name: `${Name} track`, Type: 'Audio', Album: `${Name} LP`, AlbumId: albumId, AlbumPrimaryImageTag: 'tag', AlbumArtist: Name,
    AlbumArtists: [ref(a)], Artists: [Name], ArtistItems: [ref(a)], IndexNumber: 1, ParentIndexNumber: 1, RunTimeTicks: 2_000_000_000,
    ImageTags: {}, Genres: ['Chamber Music'], ProviderIds: {},
  });
};
const compTrack = (credit, i) => {
  const items = credit.map((n) => artists.find((a) => a.Name === n) ?? joinedItem(n));
  songs.push({
    Id: hid(), Name: `Comp track ${i}`, Type: 'Audio', Album: 'Rap Comp', AlbumId: 'comp-rap', AlbumPrimaryImageTag: 'tag', AlbumArtist: 'Various Artists',
    AlbumArtists: [ref(vaComp)], Artists: credit, ArtistItems: items.map(ref), IndexNumber: i, ParentIndexNumber: 1, RunTimeTicks: 2_000_000_000,
    ImageTags: {}, Genres: ['Chamber Music'], ProviderIds: {},
  });
};
artists.push(vaComp);
compTrack(['Kendrick Lamar'], 1);
compTrack(['Busta Rhymes'], 2);
compTrack(['Drake; Future; Molly Santana'], 3);
compTrack(['Kendrick Lamar; Bilal; Anna Wise; Snoop Dogg'], 4);
compTrack(['Kendrick Lamar; Bilal; Anna Wise; Thundercat'], 5);
compTrack(['Kanye West & André 3000'], 6);
for (const n of ['Drake; 21 Savage', 'Kendrick Lamar; George Clinton; Thundercat', 'Kanye West & André 3000', 'Busta Rhymes & J Dilla', 'Selena Gomez & benny blanco']) screenshotAlbum(n);
const SCREENSHOT_JOINED = ['Drake; 21 Savage', 'Drake; Future; Molly Santana', 'Kendrick Lamar; Bilal; Anna Wise; Snoop Dogg', 'Kendrick Lamar; Bilal; Anna Wise; Thundercat',
  'Kendrick Lamar; George Clinton; Thundercat', 'Kanye West & André 3000', 'Busta Rhymes & J Dilla', 'Selena Gomez & benny blanco'];
// Variant spellings, each with its own Jellyfin artist item; the owner's aliases (GENRE_CORRECTIONS_FILE
// below) say "'N Sync" is *NSYNC and "George Strai" is George Strait.
const nsync = addArtist('*NSYNC', 'Teen Pop', 3);
const nSyncAlias = addArtist("'N Sync", 'Teen Pop', 3);
const strait = addArtist('George Strait', 'Teen Pop', 3);
const straiAlias = addArtist('George Strai', 'Teen Pop', 1);
// Albums with no genre at all (owner, Dec 18: beets left 78 untagged, Key Glock among them): Last.fm's
// artist tags say hip-hop.
const bareRapper = addArtist('Bare Rapper', '', 8);
songsOf(bareRapper).forEach((x) => { x.Genres = []; });
// Genres go album by album (owner, Dec 18). Mixed Rocker is a rock band with one punk album, which
// MusicBrainz confirms, and a live album wrongly tagged death metal, which MusicBrainz calls rock.
const albumRg = new Map(); // album id → MusicBrainz release group
const rgGenres = new Map(); // release group → MusicBrainz's genres for it
function addAlbum(a, Album, genre, count, rg, mbGenres) {
  const AlbumId = hid();
  albumRg.set(AlbumId, rg);
  rgGenres.set(rg, mbGenres);
  for (let i = 1; i <= count; i++) {
    songs.push({
      Id: hid(), Name: `${Album} song ${i}`, Type: 'Audio', Album, AlbumId, AlbumPrimaryImageTag: 'tag', AlbumArtist: a.Name, AlbumArtists: [ref(a)],
      Artists: [a.Name], ArtistItems: [ref(a)], IndexNumber: i, ParentIndexNumber: 1, RunTimeTicks: 2_000_000_000, ImageTags: {}, Genres: [genre],
      ProviderIds: { MusicBrainzRecording: uuid() },
    });
  }
}
const mixedRocker = addArtist('Mixed Rocker', 'Hard Rock', 6);
addAlbum(mixedRocker, 'Mixed Rocker II', 'Hard Rock', 6, uuid(), [{ name: 'hard rock', count: 3 }]);
addAlbum(mixedRocker, 'Punk Days', 'Punk Rock', 6, uuid(), [{ name: 'punk rock', count: 5 }, { name: 'rock', count: 1 }]);
addAlbum(mixedRocker, 'Loud Live', 'Death Metal', 6, uuid(), [{ name: 'hard rock', count: 4 }]);
// Genres that fit no family: Other.
const noise = family('Noise', 'Zzzwonk', 3, 4);

// ---- Who played what ----
const USERS = {
  tastetok: 'b0000001', famtok: 'b0000002', mixtok: 'b0000003', disctok: 'b0000004', pairtok: 'b0000005', calmtok: 'b0000006',
  weektok: 'b0000007', oldtok: 'b0000008', emptytok: 'b0000009', newtok: 'b000000a', moodtok: 'b000000b', movertok: 'b000000c',
  splittok: 'b000000d', lesstok: 'b000000e', lessmixtok: 'b000000f', othertok: 'b0000010', collabtok: 'b0000011', aliastok: 'b0000012', runtok: 'b0000013', baretok: 'b0000014', albumtok: 'b0000015',
};
const playCounts = Object.fromEntries(Object.values(USERS).map((id) => [id, new Map()]));
const play = (user, list, counts) => list.forEach((a) => songsOf(a).forEach((s, i) => counts[i] && playCounts[USERS[user]].set(s.Id, counts[i])));
const firstSix = (fam) => fam.slice(0, 6);
const usual = [...firstSix(metal), ...firstSix(rock), ...firstSix(rap), ...firstSix(calm)];
play('tastetok', [...firstSix(metal), ...firstSix(rock), ...firstSix(rap)], [30, 20, 10]);
play('tastetok', [sleepToken], [40, 40, 40]);
playCounts[USERS.tastetok].set(guestSong.Id, 50);
playCounts[USERS.tastetok].set(rockMain.Id, 50);
for (const u of ['famtok', 'mixtok', 'disctok', 'moodtok', 'runtok']) play(u, usual, [30, 20, 10]);
play('pairtok', [dubA, dubB], Array(10).fill(10));
play('calmtok', firstSix(calm), [10, 10, 10]);
play('weektok', [jazzP, jazzQ], [20, 20, 20]);
play('oldtok', folk, [5, 5, 5]);
play('emptytok', metal.slice(0, 3), [10, 10]);
play('movertok', [rock[8], rock[9], shifty], [5, 5]);
comboSongs.forEach((s) => playCounts[USERS.splittok].set(s.Id, 60));
playCounts[USERS.splittok].set(fooSong.Id, 70);
play('splittok', [atl, ewf, ...firstSix(rap)], [5, 5]);
play('lesstok', [dubA, dubB], Array(10).fill(10));
play('lessmixtok', [...firstSix(metal), ...firstSix(rap), ...firstSix(rock)], [30, 20, 10]);
play('othertok', [...noise, ...firstSix(rock)], [10, 10, 10]);
play('aliastok', [nSyncAlias], [40, 40, 40]);
play('baretok', [bareRapper], [60, 60, 60, 60]);
songsOf(mixedRocker).forEach((x) => playCounts[USERS.albumtok].set(x.Id, 40));
play('albumtok', [...firstSix(rock), ...firstSix(calm)], [30, 20, 10]);
play('baretok', [...firstSix(metal), ...firstSix(rock), ...firstSix(rap)], [30, 20, 10]);
play('aliastok', [nsync, strait], [5, 5]);
const playedBy = (user) => new Set([...playCounts[USERS[user]].keys()].map((id) => songs.find((s) => s.Id === id)?.Artists[0]));

function withUserData(s, userId, fields) {
  const pc = playCounts[userId]?.get(s.Id) ?? 0;
  const out = { ...s, UserData: { PlayCount: pc, Played: pc > 0, IsFavorite: false } };
  if (!fields.includes('Genres')) delete out.Genres;
  if (!fields.includes('ProviderIds')) delete out.ProviderIds;
  return out;
}
const artistDto = (a, fields) => {
  const { genre, ...rest } = a;
  if (!fields.includes('ProviderIds')) delete rest.ProviderIds;
  return rest;
};

// ---- Sound: Calm artists calm, Metal artists loud, Rock in between; Rap and the rest unmeasured ----
function sound(kind, i) {
  const j = (i % 5) * 0.01;
  const v = { calm: [80, -30, 0.8, 0.02, 600], mid: [120, -20, 2.5, 0.1, 1800], loud: [170, -10, 4.5, 0.2, 3200] }[kind];
  return {
    bpm: v[0] + i % 7, beatConfidence: 1, danceability: 1 + j, loudness: v[1] + j, dynamicComplexity: 3, onsetRate: v[2] + j, energy: v[3],
    brightness: v[4], noisiness: 0.1, zcr: 0.1, mfcc: Array.from({ length: 12 }, (_, k) => k * 0.1 + j),
  };
}

let up, lastfm, server, base, dataDir;
const mbAsks = [];
const lastfmTagAsks = [];
const startServer = async () => {
  const port = await freePort();
  server = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    env: {
      ...process.env, PORT: String(port), DATA_DIR: dataDir, LOG_LEVEL: 'silent', DJ_RANDOM_SEED: 'taste-dj',
      JELLYFIN_URL: `http://127.0.0.1:${up.address().port}`, LIBRARIAN_TOKEN: LIB_TOKEN,
      LASTFM_API_KEY: 'lfm-key', LASTFM_URL: `http://127.0.0.1:${lastfm.address().port}`,
      MUSICBRAINZ_URL: `http://127.0.0.1:${lastfm.address().port}`,
      LISTENBRAINZ_URL: 'http://127.0.0.1:9', LISTENBRAINZ_LABS_URL: 'http://127.0.0.1:9',
      GENRE_CORRECTIONS_FILE: join(dataDir, 'genre-corrections.json'),
    },
    stdio: 'inherit',
  });
  base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/api/health')).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Twuanflix server did not start');
};
const stopServer = () => new Promise((r) => { server.once('exit', r); server.kill(); });

before(async () => {
  up = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const q = u.searchParams;
    const send = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    const token = req.headers.authorization?.match(/Token="(.*)"/)?.[1];
    const userId = USERS[token];
    if (!userId) return send({}, 401);
    const fields = (q.get('Fields') ?? '').split(',');
    if (u.pathname === '/Users/Me') return send({ Id: userId, Name: token, Policy: { IsAdministrator: false } });
    // /Artists is track artists only (Jellyfin's Artist item values), /Artists/AlbumArtists album artists only.
    if (u.pathname === '/Artists') {
      const track = new Set(songs.flatMap((x) => x.ArtistItems.map((r) => r.Id)));
      return send({ Items: artists.filter((x) => track.has(x.Id)).map((x) => artistDto(x, fields)) });
    }
    if (u.pathname === '/Artists/AlbumArtists') {
      const album = new Set(songs.flatMap((x) => x.AlbumArtists.map((r) => r.Id)));
      return send({ Items: artists.filter((x) => album.has(x.Id)).map((x) => artistDto(x, fields)) });
    }
    if (u.pathname !== '/Items') return send({}, 404);
    if (q.get('IncludeItemTypes') === 'MusicAlbum') {
      const byAlbum = new Map();
      for (const s of songs) {
        const rg = albumRg.get(s.AlbumId);
        const al = byAlbum.get(s.AlbumId) ?? { Id: s.AlbumId, Name: s.Album, AlbumArtists: s.AlbumArtists, Genres: [], ...(rg && fields.includes('ProviderIds') ? { ProviderIds: { MusicBrainzReleaseGroup: rg } } : {}) };
        for (const g of s.Genres) if (!al.Genres.includes(g)) al.Genres.push(g);
        byAlbum.set(s.AlbumId, al);
      }
      const all = [...byAlbum.values()];
      const start = Number(q.get('StartIndex') ?? 0);
      return send({ Items: all.slice(start, start + Number(q.get('Limit') ?? all.length)), TotalRecordCount: all.length });
    }
    let list = songs.map((s) => withUserData(s, userId, fields));
    const ids = q.get('Ids');
    if (ids) {
      const want = ids.split(',').map((x) => x.replace(/-/g, '').toLowerCase());
      return send({ Items: [...list, ...artists.map((a) => artistDto(a, fields))].filter((i) => want.includes(i.Id)) });
    }
    const term = q.get('searchTerm');
    if (term) list = list.filter((s) => s.Name.toLowerCase().includes(term.toLowerCase()));
    const f = q.get('Filters');
    if (f === 'IsPlayed') list = list.filter((s) => s.UserData.Played);
    if (f === 'IsFavorite') list = list.filter((s) => s.UserData.IsFavorite);
    const artistIds = q.get('ArtistIds');
    if (artistIds) list = list.filter((s) => [...s.ArtistItems, ...s.AlbumArtists].some((a) => artistIds.split(',').includes(a.Id)));
    const sortBy = q.get('SortBy') ?? '';
    if (sortBy.startsWith('PlayCount')) list.sort((a, b) => b.UserData.PlayCount - a.UserData.PlayCount || a.Name.localeCompare(b.Name));
    else if (sortBy !== 'Random') list.sort((a, b) => a.Name.localeCompare(b.Name));
    send({ Items: list.slice(0, Number(q.get('Limit') ?? 1e9)) });
  });
  lastfm = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    const a = u.searchParams.get('artist');
    // MusicBrainz (same mock): community genres for Bare Rapper only; other ids are unknown.
    if (u.pathname.startsWith('/ws/2/artist/')) {
      mbAsks.push(u.pathname);
      if (u.pathname === `/ws/2/artist/${bareRapper.ProviderIds.MusicBrainzArtist}` && u.searchParams.get('inc') === 'genres') {
        return send({ id: bareRapper.ProviderIds.MusicBrainzArtist, name: 'Bare Rapper', genres: [{ name: 'hip hop', count: 4 }, { name: 'trap', count: 2 }, { name: 'rock', count: 0 }] });
      }
      res.writeHead(404, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'Not Found' }));
    }
    if (u.pathname.startsWith('/ws/2/release-group/')) {
      const rg = u.pathname.split('/').pop();
      mbAsks.push(u.pathname);
      if (rgGenres.has(rg) && u.searchParams.get('inc') === 'genres') return send({ id: rg, genres: rgGenres.get(rg) });
      res.writeHead(404, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'Not Found' }));
    }
    if (u.searchParams.get('method') === 'artist.gettoptags' && a === 'Bare Rapper') {
      lastfmTagAsks.push(a);
      return send({ toptags: { tag: [{ name: 'Hip-Hop', count: 100 }, { name: 'rap', count: 55 }, { name: 'seen live', count: 12 }, { name: 'metal', count: 2 }], '@attr': { artist: a } } });
    }
    if (u.searchParams.get('method') === 'artist.getsimilar' && a === 'Rap 04') {
      return send({ similarartists: { artist: ['Rock 01', 'Metal 02', 'Sleep Token', 'Rap 05'].map((name, i) => ({ name, mbid: '', match: String(0.9 - i * 0.1), url: 'x' })), '@attr': { artist: a } } });
    }
    return send({ error: 6, message: 'not found' });
  });
  await Promise.all([new Promise((r) => up.listen(0, '127.0.0.1', r)), new Promise((r) => lastfm.listen(0, '127.0.0.1', r))]);
  dataDir = mkdtempSync(join(tmpdir(), 'twuanflix-taste-'));
  writeFileSync(join(dataDir, 'genre-corrections.json'), JSON.stringify({ aliases: { "'N Sync": '*NSYNC', 'George Strai': 'George Strait' } }));
  await startServer();
  // Sound measurements, as the beets LXC sends them.
  const measured = [...calm.map((a) => ['calm', a]), ...metal.map((a) => ['loud', a]), ...rock.map((a) => ['mid', a])];
  const body = { songs: measured.flatMap(([kind, a]) => songsOf(a).map((s, i) => ({ path: `${a.Name}/${s.Name}.flac`, title: s.Name, album: s.Album, albumArtist: a.Name, artist: a.Name, ...sound(kind, i) }))) };
  const r = await fetch(base + '/hooks/analysis', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${LIB_TOKEN}` }, body: JSON.stringify(body) });
  assert.equal(r.status, 202);
});

after(() => {
  server?.kill(); up?.close(); lastfm?.close();
});

const api = async (path, token = 'tastetok', { method = 'GET', body } = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
};
const put = (token, body) => api('/api/taste', token, { method: 'PUT', body });
const dj = (token, q = '') => api(`/api/dj${q}`, token);
// A combined credit counts as its first known artist (2Pac / Above The Law → 2Pac).
const mainOf = (t) => (t.Artists[0] === combo.Name ? tupac.Name : t.Artists[0]);
const familyOfName = (name) => artists.find((a) => a.Name === name)?.genre;
const openDb = () => new DatabaseSync(join(dataDir, 'twuanflix.db'));
const gapsOf = (names) => {
  const seen = new Map();
  const gaps = [];
  names.forEach((a, i) => { if (seen.has(a)) gaps.push(i - seen.get(a) - 1); seen.set(a, i); });
  return gaps;
};

// ---- Your music taste: the API ----

test('every taste and DJ settings route needs a Jellyfin token', async () => {
  for (const [path, method] of [['/api/taste', 'GET'], ['/api/taste', 'PUT'], ['/api/taste', 'DELETE'], ['/api/taste/seen', 'POST'], ['/api/taste/artists', 'GET'], ['/api/taste/filter', 'GET'], ['/api/dj/settings', 'GET'], ['/api/dj/settings', 'PUT']]) {
    assert.equal((await api(path, null, { method, body: method === 'PUT' ? {} : undefined })).status, 401, `${method} ${path}`);
  }
});

test('the taste page: summary, genres by share of plays, others in the library, top artists, nothing left out, not seen', async () => {
  const { status, body } = await api('/api/taste');
  assert.equal(status, 200);
  const expectedPlays = [...playCounts[USERS.tastetok].values()].reduce((a, b) => a + b, 0);
  assert.equal(body.summary.plays, expectedPlays);
  assert.equal(body.summary.favorites, 0);
  assert.equal(body.summary.hasPlays, true);
  assert.deepEqual(body.genres.map((g) => g.key).sort(), ['hiphop', 'metal', 'rock']);
  assert.ok(body.genres.every((g, i) => i === 0 || g.plays <= body.genres[i - 1].plays), 'biggest first');
  assert.ok(Math.abs(body.genres.reduce((n, g) => n + g.share, 0) - 1) < 0.01);
  assert.equal(body.summary.mainFamilies[0], body.genres[0].name);
  assert.ok(body.genres.every((g) => g.choice === 'normal'));
  // Metal includes Sleep Token; the guest song counts for Rap 03 (hip-hop), the Rock 01 one for rock.
  const metalPlays = [...firstSix(metal), sleepToken].flatMap(songsOf).reduce((n, s) => n + (playCounts[USERS.tastetok].get(s.Id) ?? 0), 0);
  assert.equal(body.genres.find((g) => g.key === 'metal').plays, metalPlays);
  const others = body.otherGenres.map((g) => g.key);
  for (const k of ['chill', 'jazz', 'reggae', 'country']) assert.ok(others.includes(k), `${k} under others: ${others}`);
  assert.ok(body.artists.length > 0 && body.artists.length <= 25);
  const st = body.artists.find((a) => a.name === 'Sleep Token');
  assert.deepEqual({ family: st.family, choice: st.choice, id: st.id, hasPicture: Boolean(st.imageTag) }, { family: { key: 'metal', name: 'Metal' }, choice: 'normal', id: sleepToken.Id, hasPicture: true });
  assert.deepEqual(body.leftOut, []);
  assert.equal(body.seen, false);
});

test('seen: once per person, shown in /api/me and the DJ response', async () => {
  assert.equal((await api('/api/me')).body.tasteSeen, false);
  assert.equal((await dj('tastetok')).body.tasteSeen, false);
  assert.deepEqual((await api('/api/taste/seen', 'tastetok', { method: 'POST' })).body, { seen: true });
  assert.equal((await api('/api/me')).body.tasteSeen, true);
  assert.equal((await api('/api/taste')).body.seen, true);
  assert.equal((await dj('tastetok')).body.tasteSeen, true);
  assert.equal((await api('/api/me', 'famtok')).body.tasteSeen, false, 'other people are separate');
});

test('saving choices: shapes, bad input, and the cached mixes are cleared at once', async () => {
  const before = await api('/api/mixes');
  assert.ok(before.body.mixes.some((m) => m.tracks.some((t) => familyOfName(mainOf(t)) === 'Heavy Metal' && mainOf(t) !== 'Sleep Token')), 'metal in mixes before');
  const fam = await put('tastetok', { kind: 'family', key: 'metal', value: 'dislike' });
  assert.equal(fam.status, 200);
  assert.equal(fam.body.mixesChanged, true);
  assert.deepEqual({ kind: fam.body.choice.kind, key: fam.body.choice.key, value: fam.body.choice.value, name: fam.body.choice.name }, { kind: 'family', key: 'metal', value: 'dislike', name: 'Metal' });
  const st = await put('tastetok', { kind: 'artist', id: sleepToken.Id, value: 'more' });
  assert.deepEqual({ key: st.body.choice.key, name: st.body.choice.name, mbid: st.body.choice.mbid, id: st.body.choice.id }, { key: 'sleep token', name: 'Sleep Token', mbid: sleepToken.ProviderIds.MusicBrainzArtist, id: sleepToken.Id });
  assert.equal((await put('tastetok', { kind: 'artist', id: rock[0].Id, value: 'dislike' })).status, 200);
  const song = await put('tastetok', { kind: 'song', id: named('Rap 02 song 1').Id, value: 'dislike' });
  assert.deepEqual({ name: song.body.choice.name, artistName: song.body.choice.artistName, value: song.body.value }, { name: 'Rap 02 song 1', artistName: 'Rap 02', value: 'dislike' });

  assert.equal((await put('tastetok', { kind: 'family', key: 'nope', value: 'more' })).status, 400);
  assert.equal((await put('tastetok', { kind: 'song', id: 'f'.repeat(32), value: 'dislike' })).status, 404);
  assert.equal((await put('tastetok', { kind: 'song', id: rock[1].Id, value: 'dislike' })).status, 404, 'an artist id is not a song');
  assert.equal((await put('tastetok', { kind: 'artist', value: 'more' })).status, 400);
  assert.equal((await put('tastetok', { kind: 'family', key: 'rock', value: 'maybe' })).status, 400);

  // Same day, but rebuilt: the disliked family is gone.
  const afterMixes = await api('/api/mixes');
  const all = afterMixes.body.mixes.flatMap((m) => m.tracks);
  assert.ok(!all.some((t) => familyOfName(mainOf(t)) === 'Heavy Metal' && mainOf(t) !== 'Sleep Token'), 'no Metal except Sleep Token');
  assert.ok(!all.some((t) => mainOf(t) === 'Rock 01'));
  assert.ok(!all.some((t) => t.Name === 'Rap 02 song 1'));
  assert.ok(all.some((t) => t.Id === guestSong.Id), 'a song where a disliked artist only features still plays');
  assert.ok(!all.some((t) => t.Id === rockMain.Id), 'a disliked main artist with a guest stays out');
});

test('the page shows the choices and the left-out list (family, artist, song with display names)', async () => {
  const { body } = await api('/api/taste');
  assert.equal(body.genres.find((g) => g.key === 'metal').choice, 'dislike');
  assert.equal(body.artists.find((a) => a.name === 'Sleep Token').choice, 'more');
  assert.equal(body.artists.find((a) => a.name === 'Rock 01').choice, 'dislike');
  const left = body.leftOut.map((x) => `${x.kind}:${x.name}${x.artistName ? ` by ${x.artistName}` : ''}`).sort();
  assert.deepEqual(left, ['artist:Rock 01', 'family:Metal', 'song:Rap 02 song 1 by Rap 02']);
  const artistsSearch = await api('/api/taste/artists?q=sleep');
  assert.equal(artistsSearch.body.total, 1);
  assert.deepEqual(artistsSearch.body.sections.map((x) => x.key), ['metal'], 'only sections with a match');
  const st = artistsSearch.body.sections[0].artists[0];
  assert.deepEqual({ name: st.name, choice: st.choice, family: st.family.key }, { name: 'Sleep Token', choice: 'more', family: 'metal' });
});

test('the DJ leaves out disliked families, artists and songs; an artist on More beats a disliked family', async () => {
  let sleepTokenSongs = 0;
  for (let i = 0; i < 6; i++) {
    const { body } = await dj('tastetok');
    assert.ok(body.tracks.length >= 10, `set ${i}: ${body.tracks.length} songs`);
    for (const t of body.tracks) {
      assert.ok(familyOfName(mainOf(t)) !== 'Heavy Metal' || mainOf(t) === 'Sleep Token', `metal: ${t.Name}`);
      assert.notEqual(mainOf(t), 'Rock 01');
      assert.notEqual(t.Name, 'Rap 02 song 1');
    }
    sleepTokenSongs += body.tracks.filter((t) => mainOf(t) === 'Sleep Token').length;
  }
  assert.ok(sleepTokenSongs > 0, 'Sleep Token (More) still plays with Metal disliked');
});

test('radio leaves them out too; Shuffle all (in the app) gets a filter list', async () => {
  const r = await api(`/api/radio/similar?seed=${named('Rap 04 song 1').Id}`);
  assert.equal(r.status, 200);
  const names = new Set(r.body.similar.map(mainOf));
  assert.ok(!names.has('Rock 01') && !names.has('Metal 02'), [...names].join());
  assert.ok(names.has('Sleep Token') && names.has('Rap 05'), [...names].join());

  const { body } = await api('/api/taste/filter');
  const ids = new Set(body.artistIds);
  assert.ok(ids.has(rock[0].Id) && ids.has(metal[1].Id));
  assert.ok(!ids.has(sleepToken.Id), 'More beats the family');
  assert.ok(!ids.has(rap[2].Id), 'the guest song\'s main artist plays');
  assert.ok(body.artistNames.includes('Rock 01'));
  assert.deepEqual(body.songIds, [named('Rap 02 song 1').Id]);
  assert.deepEqual(body.families, ['metal']);
  assert.deepEqual(body.less, { artistIds: [], artistNames: [], songIds: [], families: [] });
  assert.equal(body.lessKeep, 0.5);
  const none = { artistIds: [], artistNames: [], songIds: [], families: [] };
  assert.deepEqual((await api('/api/taste/filter', 'famtok')).body, { ...none, less: none, lessKeep: 0.5 });
});

test('Normal removes a choice; Start over clears them all and the mixes', async () => {
  const r = await put('tastetok', { kind: 'artist', name: 'Sleep Token', value: 'normal' });
  assert.equal(r.body.choice, null);
  assert.equal((await api('/api/taste')).body.artists.find((a) => a.name === 'Sleep Token').choice, 'normal');
  const db = openDb();
  db.prepare(`INSERT OR REPLACE INTO daily_mixes (user_id, day, json) VALUES ('${USERS.tastetok}', '2099-01-01', '{}')`).run();
  db.close();
  assert.deepEqual((await api('/api/taste', 'tastetok', { method: 'DELETE' })).body, { cleared: true, mixesChanged: true });
  const page = (await api('/api/taste')).body;
  assert.deepEqual(page.leftOut, []);
  assert.ok(page.genres.every((g) => g.choice === 'normal'));
  assert.equal(page.seen, true, 'start over keeps the seen flag');
  const db2 = openDb();
  assert.equal(db2.prepare('SELECT COUNT(*) AS n FROM daily_mixes WHERE user_id = ?').get(USERS.tastetok).n, 0);
  assert.equal(db2.prepare('SELECT COUNT(*) AS n FROM taste_choices WHERE user_id = ?').get(USERS.tastetok).n, 0);
  db2.close();
});

test('everything left out: the DJ says nothing is left to play', async () => {
  await put('emptytok', { kind: 'family', key: 'metal', value: 'dislike' });
  const { status, body } = await dj('emptytok');
  assert.equal(status, 200);
  assert.deepEqual(body.tracks, []);
  assert.equal(body.nothingLeft, true);
  assert.equal(body.message, 'Nothing left to play. Change your music taste to bring some back.');
  const fresh = await dj('newtok');
  assert.deepEqual(fresh.body.tracks, []);
  assert.equal(fresh.body.nothingLeft, undefined, 'someone with no plays just has nothing yet');
});

// ---- The DJ's rules ----

test('More comes up about twice as often as a favourite to start from (200 seeded sets)', async () => {
  await put('pairtok', { kind: 'artist', id: dubA.Id, value: 'more' });
  const first = { 'Dub A': 0, 'Dub B': 0 };
  const db = openDb();
  for (let i = 0; i < 200; i++) {
    // Measure the choice alone: forget what was played, so neither artist runs out of fresh songs.
    db.prepare('DELETE FROM dj_history WHERE user_id = ?').run(USERS.pairtok);
    const { body } = await dj('pairtok');
    first[body.segments[0].artist]++;
    if (body.segments[0].artist === 'Dub A') assert.equal(body.segments[0].reason, 'You asked for more Dub A');
  }
  db.close();
  const ratio = first['Dub A'] / first['Dub B'];
  // Expected 2x; 200 draws spread it by about ±0.5x (the pure rule is checked tightly in dj-plan.test.mjs).
  assert.ok(ratio > 1.3 && ratio < 3.2, `Dub A started ${first['Dub A']} sets, Dub B ${first['Dub B']} (${ratio.toFixed(2)}x)`);
});

const sets = {};
const takeSets = async (token, count) => {
  sets[token] ??= [];
  for (let i = 0; i < count; i++) sets[token].push((await dj(token)).body);
  return sets[token];
};

test('spacing: up to 2 songs per artist, at least 6 between them with a varying gap, never A, B, A, some artists once', async () => {
  const list = await takeSets('mixtok', 4);
  const allGaps = new Set();
  let singles = 0;
  for (const set of list) {
    assert.ok(set.tracks.length >= 20, `${set.tracks.length} songs`);
    const names = set.tracks.map(mainOf);
    const counts = names.reduce((m, a) => m.set(a, (m.get(a) ?? 0) + 1), new Map());
    assert.ok([...counts.values()].every((c) => c <= 2), JSON.stringify([...counts]));
    singles += [...counts.values()].filter((c) => c === 1).length;
    for (let i = 1; i < names.length; i++) assert.notEqual(names[i], names[i - 1]);
    for (let i = 2; i < names.length; i++) assert.notEqual(names[i], names[i - 2], `A, B, A at ${i}: ${names.join(' | ')}`);
    const gaps = gapsOf(names);
    assert.ok(gaps.every((g) => g >= 6), `gaps ${gaps}`);
    gaps.forEach((g) => allGaps.add(g));
    assert.equal(new Set(set.tracks.map((t) => t.Id)).size, set.tracks.length);
    assert.equal(set.segments.length, counts.size);
    set.segments.forEach((s) => assert.equal(names.indexOf(s.artist), s.start));
  }
  // Gaps vary, though inside 6–12 song genre stretches they're mostly 6 to 10.
  assert.ok(allGaps.size >= 2, `gaps vary: ${[...allGaps].sort((a, b) => a - b)}`);
  assert.ok(singles > 0, 'some artists get one song');
});

test('genre stretches: a few songs of one genre, then a change, not one-off jumps (owner, Dec 17)', async () => {
  // Owner: "mostly plays metal but then sometimes jumps to busta rhymes or logic, or post malone then back
  // to metal". Each set moves in stretches of one family (DJ.runSongs); a stretch only ends early when that
  // family has run out around here.
  const blocks = [];
  let sets = 0;
  let changes = 0;
  for (let i = 0; i < 6; i++) {
    const { body } = await dj('runtok');
    if (body.tracks.length < 20) continue;
    sets++;
    // Bare Rapper's albums have no genre; MusicBrainz's genres make them Hip-Hop (test further down).
    const fams = body.tracks.map((t) => (mainOf(t) === 'Bare Rapper' ? 'hiphop' : familyKey(familyOfName(mainOf(t)))));
    const these = [];
    fams.forEach((f, j) => (j && f === fams[j - 1] ? these[these.length - 1].n++ : these.push({ f, n: 1 })));
    changes += these.length - 1;
    blocks.push(...these.slice(0, -1).map((b) => b.n)); // the last stretch is cut by the set's end
    // Never straight back: A-genre, one song of B, back to A.
    for (let j = 1; j + 1 < these.length; j++) assert.ok(!(these[j].n === 1 && these[j - 1].f === these[j + 1].f), fams.join(' | '));
  }
  assert.ok(sets >= 5, `${sets} full sets`);
  assert.ok(changes >= sets, `${changes} genre changes in ${sets} sets: it does move on`);
  const short = blocks.filter((n) => n < Math.min(...DJ_RUN_SONGS)).length;
  const mean = blocks.reduce((a, b) => a + b, 0) / blocks.length;
  assert.ok(mean >= 6, `stretches average ${mean.toFixed(1)} songs: ${blocks}`);
  assert.ok(short <= blocks.length / 4, `${short} of ${blocks.length} stretches cut short: ${blocks}`);
});

test('deeper cuts: of an artist\'s two songs, one is from their most played and one rarely or never played', async () => {
  const played = playedBy('mixtok');
  let pairs = 0;
  const heard = new Set(); // played songs wait a week, so an artist's most played can run out
  for (const set of sets.mixtok) {
    const byArtist = new Map();
    for (const t of set.tracks) byArtist.set(mainOf(t), [...(byArtist.get(mainOf(t)) ?? []), t]);
    const before = new Set(heard);
    set.tracks.forEach((t) => heard.add(t.Id));
    for (const [name, ts] of byArtist) {
      const familiarLeft = songs.some((s) => s.Artists[0] === name && (playCounts[USERS.mixtok].get(s.Id) ?? 0) > 2 && !before.has(s.Id));
      if (ts.length < 2 || !played.has(name) || !familiarLeft) continue;
      pairs++;
      const p = ts.map((t) => t.UserData.PlayCount).sort((a, b) => b - a);
      assert.ok(p[0] > 2 && p[1] <= 2, `${name}: plays ${p}`);
    }
  }
  assert.ok(pairs >= 5, `${pairs} pairs checked`);
});

test('Familiar / Mixed / Discover: about 8, 5 and 2 in 10 artists from the most played', async () => {
  assert.deepEqual((await api('/api/dj/settings', 'famtok')).body.mode, 'mixed', 'Mixed by default');
  assert.equal((await api('/api/dj/settings', 'famtok', { method: 'PUT', body: { mode: 'familiar' } })).body.mode, 'familiar');
  assert.equal((await api('/api/dj/settings', 'disctok', { method: 'PUT', body: { mode: 'discover' } })).body.mode, 'discover');
  assert.equal((await api('/api/dj/settings', 'disctok', { method: 'PUT', body: { mode: 'loud' } })).status, 400);
  const share = async (token) => {
    const played = playedBy(token);
    const list = await takeSets(token, token === 'mixtok' ? 1 : 5); // mixtok already has 4 sets from the spacing test
    const segs = list.flatMap((s) => s.segments);
    return { share: segs.filter((s) => played.has(s.artist)).length / segs.length, segs };
  };
  const fam = await share('famtok');
  const mix = await share('mixtok');
  const disc = await share('disctok');
  assert.ok(fam.share >= 0.65, `Familiar: ${fam.share.toFixed(2)}`);
  // ~85 artists each, so about ±0.05 of noise around 0.8 / 0.5 / ~0.25 (the first artist is always a favourite).
  assert.ok(mix.share >= 0.35 && mix.share <= 0.68, `Mixed: ${mix.share.toFixed(2)}`);
  assert.ok(disc.share <= 0.4, `Discover: ${disc.share.toFixed(2)}`);
  assert.ok(sets.disctok[0].settings.mode === 'discover');
  // Discover still follows similarity: new artists come from the family of the artist before.
  assert.ok(disc.segs.some((s) => s.reason === 'Something new for you'));
});

test('moods: Chill and Upbeat use measured songs only; Any can play unmeasured ones', async () => {
  await api('/api/dj/settings', 'moodtok', { method: 'PUT', body: { mood: 'chill' } });
  for (let i = 0; i < 2; i++) {
    const { body } = await dj('moodtok');
    assert.equal(body.settings.mood, 'chill');
    assert.ok(body.tracks.length >= 10, `${body.tracks.length} chill songs`);
    assert.ok(body.tracks.every((t) => ['Ambient', 'Hard Rock'].includes(familyOfName(mainOf(t)))), body.tracks.map(mainOf).join());
    assert.ok(body.tracks.some((t) => familyOfName(mainOf(t)) === 'Ambient'));
    assert.equal(body.moodWidened, undefined);
  }
  await api('/api/dj/settings', 'moodtok', { method: 'PUT', body: { mood: 'upbeat' } });
  for (let i = 0; i < 2; i++) {
    const { body } = await dj('moodtok');
    assert.ok(body.tracks.length >= 10);
    assert.ok(body.tracks.every((t) => ['Heavy Metal', 'Hard Rock'].includes(familyOfName(mainOf(t)))), body.tracks.map(mainOf).join());
  }
  await api('/api/dj/settings', 'moodtok', { method: 'PUT', body: { mood: 'any' } });
  let unmeasured = 0;
  for (let i = 0; i < 3; i++) unmeasured += (await dj('moodtok')).body.tracks.filter((t) => familyOfName(mainOf(t)) === 'Hip Hop').length;
  assert.ok(unmeasured > 0, 'unmeasured (hip-hop) songs play in Any');
});

test('moods: too few songs widens to the nearest and says so', async () => {
  await api('/api/dj/settings', 'calmtok', { method: 'PUT', body: { mood: 'upbeat' } });
  const { body } = await dj('calmtok');
  assert.ok(body.tracks.length >= 6, `${body.tracks.length} songs`);
  assert.equal(body.moodWidened, true);
  assert.equal(body.note, 'Not many upbeat songs here, so some are calmer');
  assert.ok(body.tracks.every((t) => familyOfName(mainOf(t)) === 'Ambient'), 'only measured songs, nearest first');
  assert.ok(body.tracks.every((t) => body.trackReasons[t.Id] === body.note));
});

test('DJ history: a song waits a week; older plays come back', async () => {
  const db = openDb();
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const ins = db.prepare('INSERT INTO dj_history (user_id, track_id, artist_key, played_at) VALUES (?, ?, ?, ?)');
  songsOf(jazzP).forEach((s) => ins.run(USERS.weektok, s.Id, 'jazz p', now - 6 * day));
  songsOf(jazzQ).forEach((s) => ins.run(USERS.weektok, s.Id, 'jazz q', now - 8 * day));
  db.close();
  const pIds = new Set(songsOf(jazzP).map((s) => s.Id));
  let qSongs = 0;
  for (let i = 0; i < 2; i++) {
    const { body } = await dj('weektok');
    assert.ok(body.tracks.length >= 20, `${body.tracks.length} songs`);
    assert.ok(!body.tracks.some((t) => pIds.has(t.Id)), 'played 6 days ago: still waiting');
    qSongs += body.tracks.filter((t) => mainOf(t) === 'Jazz Q').length;
  }
  assert.ok(qSongs > 0, 'played 8 days ago: back');
  const db2 = openDb();
  assert.equal(db2.prepare('SELECT COUNT(*) AS n FROM dj_history WHERE played_at < ?').get(now - 7 * day).n, 0, 'week-old rows removed');
  db2.close();
});

test('DJ history survives a server restart', async () => {
  const before = new Set();
  for (const set of await takeSets('weektok', 1)) set.tracks.forEach((t) => before.add(t.Id));
  const db = openDb();
  const earlier = db.prepare('SELECT track_id FROM dj_history WHERE user_id = ?').all(USERS.weektok).map((r) => r.track_id);
  db.close();
  await stopServer();
  await startServer();
  const { body } = await dj('weektok');
  assert.ok(body.tracks.length >= 20, `${body.tracks.length} songs`);
  const heard = new Set(earlier);
  assert.ok(before.size > 0 && [...before].every((id) => heard.has(id)));
  assert.ok(!body.tracks.some((t) => heard.has(t.Id)), 'nothing from the last week comes back after the restart');
});

test('running short: the songs played longest ago come back first', async () => {
  // Every song this person could get was played in the last week, a different hour each.
  const all = folk.flatMap(songsOf);
  const age = new Map(all.map((s, i) => [s.Id, ((i * 37) % all.length) + 1])); // hours ago, spread over artists
  const db = openDb();
  const ins = db.prepare('INSERT INTO dj_history (user_id, track_id, artist_key, played_at) VALUES (?, ?, ?, ?)');
  const now = Date.now();
  for (const s of all) ins.run(USERS.oldtok, s.Id, s.Artists[0].toLowerCase(), now - age.get(s.Id) * 3600_000);
  db.close();
  const { body } = await dj('oldtok');
  assert.ok(body.tracks.length >= 15, `${body.tracks.length} songs`);
  const oldest = all.reduce((a, b) => (age.get(a.Id) > age.get(b.Id) ? a : b));
  assert.ok(body.tracks.some((t) => t.Id === oldest.Id), 'the oldest-played song is back');
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const got = mean(body.tracks.map((t) => age.get(t.Id)));
  const overall = mean([...age.values()]);
  assert.ok(got > overall * 1.3, `average age ${got.toFixed(1)} h vs ${overall.toFixed(1)} h overall`);
});

test('reasons: favourites, similar artists, something new and "You asked for more <family>"', async () => {
  await put('mixtok', { kind: 'family', key: 'hiphop', value: 'more' });
  const reasons = new Set();
  for (let i = 0; i < 3; i++) (await dj('mixtok')).body.segments.forEach((s) => reasons.add(s.reason.replace(/^Similar to .+/, 'Similar to …')));
  for (const r of ['One you play a lot', 'Similar to …', 'Something new for you', 'You asked for more Hip-Hop']) assert.ok(reasons.has(r), `${r} in ${[...reasons]}`);
  await api('/api/taste', 'mixtok', { method: 'DELETE' });
});

// ---- Choices follow the library through rescans ----

test('an artist renamed in a rescan is found again by MusicBrainz id; one that leaves the library is kept but hidden', async () => {
  await put('movertok', { kind: 'artist', id: shifty.Id, value: 'dislike' });
  // Rescan: new name and id, same MusicBrainz id.
  const oldName = shifty.Name;
  shifty.Name = 'Shifty Collective';
  shifty.Id = hid();
  for (const s of songs.filter((x) => x.Artists[0] === oldName)) {
    Object.assign(s, { Artists: [shifty.Name], ArtistItems: [ref(shifty)], AlbumArtists: [ref(shifty)], AlbumArtist: shifty.Name });
  }
  let page = (await api('/api/taste', 'movertok')).body;
  assert.deepEqual(page.leftOut.map((x) => x.name), ['Shifty Collective']);
  assert.equal(page.leftOut[0].id, shifty.Id);
  assert.ok((await api('/api/taste/filter', 'movertok')).body.artistNames.includes('Shifty Collective'));
  // Gone from the library: hidden, still stored.
  const idx = artists.indexOf(shifty);
  artists.splice(idx, 1);
  const moved = songs.filter((x) => x.Artists[0] === 'Shifty Collective');
  moved.forEach((s) => songs.splice(songs.indexOf(s), 1));
  page = (await api('/api/taste', 'movertok')).body;
  assert.deepEqual(page.leftOut, []);
  const db = openDb();
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM taste_choices WHERE user_id = ? AND kind = 'artist'`).get(USERS.movertok).n, 1);
  db.close();
  // Back again: shown again.
  artists.splice(idx, 0, shifty);
  songs.push(...moved);
  page = (await api('/api/taste', 'movertok')).body;
  assert.deepEqual(page.leftOut.map((x) => x.name), ['Shifty Collective']);
});

test('a disliked song gets a new id in a rescan: found by recording id, else by tag key, and the new id saved', async () => {
  const byRec = named('Rock 09 song 2');
  const byTag = named('Rock 10 song 2');
  assert.ok(byRec.ProviderIds.MusicBrainzRecording && !byTag.ProviderIds.MusicBrainzRecording);
  await put('movertok', { kind: 'song', id: byRec.Id, value: 'dislike' });
  await put('movertok', { kind: 'song', id: byTag.Id, value: 'dislike' });
  byRec.Id = hid();
  byTag.Id = hid();
  byTag.Name = 'Rock 10 Song 2!'; // a retag changes punctuation and case only: the tag key still matches
  const page = (await api('/api/taste', 'movertok')).body;
  const songsLeft = page.leftOut.filter((x) => x.kind === 'song');
  assert.deepEqual(songsLeft.map((x) => x.id).sort(), [byRec.Id, byTag.Id].sort());
  const db = openDb();
  const keys = db.prepare(`SELECT key FROM taste_choices WHERE user_id = ? AND kind = 'song'`).all(USERS.movertok).map((r) => r.key);
  db.close();
  assert.deepEqual(keys.sort(), [byRec.Id, byTag.Id].sort(), 'new ids saved back');
  assert.deepEqual((await api('/api/taste/filter', 'movertok')).body.songIds.sort(), [byRec.Id, byTag.Id].sort());
});

// ---- Combined artist names ("2Pac / Above The Law") ----

const allArtistNames = (body) => body.sections.flatMap((x) => x.artists.map((a) => a.name));

test('combined credits: All artists and the top artists list only real artists; their plays count for the main one', async () => {
  const all = (await api('/api/taste/artists', 'splittok')).body;
  const names = allArtistNames(all);
  for (const n of ['2Pac', 'Above The Law', 'Earth, Wind & Fire']) assert.ok(names.includes(n), `${n} listed`);
  assert.ok(!names.includes('2Pac / Above The Law'), 'a combination of known artists is not an artist');
  assert.ok(!names.includes('Foo / Bar'), 'a combination naming nobody known is dropped');
  assert.equal(names.length, new Set(names).size, 'each artist once');
  const page = (await api('/api/taste', 'splittok')).body;
  const top = page.artists.map((a) => a.name);
  assert.equal(top[0], '2Pac', `2Pac gets the combined songs' plays: ${top}`);
  assert.ok(!top.some((n) => n.includes('/')), top.join());
  assert.equal(page.genres[0].key, 'hiphop');
});

test('combined credits: disliking 2Pac leaves out "2Pac / Above The Law" songs everywhere; the filter lists the combined name', async () => {
  await put('splittok', { kind: 'artist', id: tupac.Id, value: 'dislike' });
  const comboIds = new Set(comboSongs.map((s) => s.Id));
  for (let i = 0; i < 4; i++) {
    const { body } = await dj('splittok');
    assert.ok(!body.tracks.some((t) => comboIds.has(t.Id) || t.Artists[0] === '2Pac'), body.tracks.map((t) => t.Name).join());
  }
  const mixes = (await api('/api/mixes', 'splittok')).body.mixes.flatMap((m) => m.tracks);
  assert.ok(!mixes.some((t) => comboIds.has(t.Id)), 'not in mixes');
  const f = (await api('/api/taste/filter', 'splittok')).body;
  assert.ok(f.artistNames.includes('2Pac') && f.artistNames.includes('2Pac / Above The Law'), f.artistNames.join());
  assert.ok(f.artistIds.includes(combo.Id));
  assert.ok(!f.artistNames.includes('Above The Law'), 'the other artist in the credit still plays on their own');
  // Before the dislike, the DJ plays the combined songs as 2Pac's.
  await put('splittok', { kind: 'artist', id: tupac.Id, value: 'normal' });
  let combos = 0;
  for (let i = 0; i < 4; i++) {
    const { body } = await dj('splittok');
    combos += body.tracks.filter((t) => comboIds.has(t.Id)).length;
    if (body.tracks.some((t) => comboIds.has(t.Id))) assert.ok(body.segments.some((x) => x.artist === '2Pac'), 'under 2Pac\'s segment');
  }
  assert.ok(combos > 0, 'combined songs play as 2Pac');
});

test('combined credits: setting a combined artist (by its id or name) saves the main known artist', async () => {
  const byId = await put('splittok', { kind: 'artist', id: combo.Id, value: 'less' });
  assert.equal(byId.status, 200);
  assert.deepEqual([byId.body.choice.key, byId.body.choice.name, byId.body.choice.id], ['2pac', '2Pac', tupac.Id]);
  const byName = await put('splittok', { kind: 'artist', name: 'Avril Lavigne & 2Pac feat. Nate Dogg', value: 'dislike' });
  assert.equal(byName.body.choice.name, '2Pac', 'unknown parts skipped; the guest is never the main one');
  const page = (await api('/api/taste', 'splittok')).body;
  assert.equal(page.artists.find((a) => a.name === '2Pac').choice, 'dislike', 'the same choice the page shows');
  // A combination naming nobody known is saved as it is (it still matches songs credited to it).
  const foo = await put('splittok', { kind: 'artist', id: fooBar.Id, value: 'dislike' });
  assert.deepEqual([foo.body.choice.key, foo.body.choice.name], ['foo bar', 'Foo / Bar']);
  // A guest-only combination ("Foo feat. 2Pac"): 2Pac is only a guest, so it's saved as it is.
  const guest = await put('splittok', { kind: 'artist', name: 'Foo feat. 2Pac', value: 'dislike' });
  assert.equal(guest.body.choice.name, 'Foo feat. 2Pac');
  for (const b of [{ id: tupac.Id }, { id: fooBar.Id }, { name: 'Foo feat. 2Pac' }]) await put('splittok', { kind: 'artist', ...b, value: 'normal' });
  const db = openDb();
  const left = db.prepare(`SELECT key FROM taste_choices WHERE user_id = ? AND kind = 'artist'`).all(USERS.splittok);
  db.close();
  assert.deepEqual(left, []);
});

test('artists with no album of their own (guests, compilation singers) are listed; Various Artists is not', async () => {
  const names = allArtistNames((await api('/api/taste/artists', 'splittok')).body);
  assert.ok(names.includes('Nate Dogg'), 'a guest');
  assert.ok(names.includes('Comp Singer'), 'a compilation singer');
  assert.ok(!names.includes('Various Artists'));
  assert.ok(!names.includes('2Pac / Above The Law') && !names.includes('Foo / Bar'), 'joined names still are not artists');
});

test('collaboration albums: "Willie Nelson & Merle Haggard" is Willie Nelson\'s album; real bands stay whole', async () => {
  const all = (await api('/api/taste/artists', 'collabtok')).body;
  const names = allArtistNames(all);
  for (const n of ['Willie Nelson', 'Prince Daddy & The Hyena', 'Earth, Wind & Fire', 'Tim McGraw', 'Faith Hill']) assert.ok(names.includes(n), `${n} listed`);
  for (const n of ['Willie Nelson & Merle Haggard', 'Willie Nelson & Asleep at the Wheel', 'Tim McGraw & Faith Hill']) assert.ok(!names.includes(n), `${n} is not an artist`);
  const w = all.sections.flatMap((x) => x.artists).find((a) => a.name === 'Willie Nelson');
  assert.equal(w.family.key, 'pop', 'his two collaboration albums (Teen Pop) count toward his family, over his own (Classical)');
  // A choice saved under the collaboration name before moves to Willie Nelson.
  const db = openDb();
  db.prepare(`INSERT INTO taste_choices (user_id, kind, key, value, name, jellyfin_id) VALUES (?, 'artist', 'willie nelson and merle haggard', 'dislike', 'Willie Nelson & Merle Haggard', ?)`)
    .run(USERS.collabtok, willieMerle.Id);
  db.close();
  const page = (await api('/api/taste', 'collabtok')).body;
  assert.deepEqual(page.leftOut.map((x) => [x.name, x.id]), [['Willie Nelson', willie.Id]]);
  const f = (await api('/api/taste/filter', 'collabtok')).body;
  for (const n of ['Willie Nelson', 'Willie Nelson & Merle Haggard', 'Willie Nelson & Asleep at the Wheel']) assert.ok(f.artistNames.includes(n), `${n} in the filter: ${f.artistNames}`);
  assert.ok(f.artistIds.includes(willieMerle.Id));
  assert.ok(!f.artistNames.includes('Prince Daddy & The Hyena'));
  // Setting the collaboration (Library's artist page) saves Willie Nelson.
  const put1 = await put('collabtok', { kind: 'artist', id: willieMerle.Id, value: 'normal' });
  assert.equal(put1.status, 200);
  assert.deepEqual((await api('/api/taste', 'collabtok')).body.leftOut, []);
});

test('owner screenshots: joined credits of a one-name artist are not artists of their own', async () => {
  const names = allArtistNames((await api('/api/taste/artists', 'collabtok')).body);
  for (const n of ['Drake', 'Kanye West', 'Selena Gomez', 'Kendrick Lamar', 'Busta Rhymes']) assert.ok(names.includes(n), `${n} listed`);
  for (const n of SCREENSHOT_JOINED) assert.ok(!names.includes(n), `${n} is not its own artist`);
  // Their songs count as the first artist: a Dislike on Drake covers both joined entries.
  await put('collabtok', { kind: 'artist', id: drake.Id, value: 'dislike' });
  const f = (await api('/api/taste/filter', 'collabtok')).body;
  for (const n of ['Drake', 'Drake; 21 Savage', 'Drake; Future; Molly Santana']) assert.ok(f.artistNames.includes(n), `${n} in the filter`);
  assert.ok(!f.artistNames.includes('Kanye West & André 3000'));
  await put('collabtok', { kind: 'artist', id: drake.Id, value: 'normal' });
});

test('aliases: "\'N Sync" is *NSYNC and "George Strai" is George Strait everywhere; old choices move', async () => {
  const all = (await api('/api/taste/artists', 'aliastok')).body;
  const names = allArtistNames(all);
  for (const n of ['*NSYNC', 'George Strait']) assert.equal(names.filter((x) => x === n).length, 1, `${n} once`);
  for (const n of ["'N Sync", 'George Strai']) assert.ok(!names.includes(n), `${n} is not listed`);
  const ns = all.sections.flatMap((x) => x.artists).find((a) => a.name === '*NSYNC');
  assert.equal(ns.id, nsync.Id, 'the canonical artist\'s own entry');
  // Plays under the alias count for the canonical artist.
  const page = (await api('/api/taste', 'aliastok')).body;
  assert.equal(page.artists[0].name, '*NSYNC', page.artists.map((a) => a.name).join());
  assert.ok(!page.artists.some((a) => a.name === "'N Sync"));
  // The DJ plays the alias's songs as *NSYNC's.
  let aliasSongs = 0;
  for (let i = 0; i < 3; i++) {
    const { body } = await dj('aliastok');
    const t = body.tracks.filter((x) => x.Artists[0] === "'N Sync");
    aliasSongs += t.length;
    if (t.length) assert.ok(body.segments.some((x) => x.artist === '*NSYNC'), 'under *NSYNC');
    assert.ok(!body.segments.some((x) => x.artist === "'N Sync"));
  }
  assert.ok(aliasSongs > 0, "'N Sync songs play as *NSYNC");
  // Dislike (by the alias's own item, as from Library) saves the canonical artist and covers both.
  const d = await put('aliastok', { kind: 'artist', id: nSyncAlias.Id, value: 'dislike' });
  assert.deepEqual([d.body.choice.key, d.body.choice.name], ['nsync', '*NSYNC']);
  const f = (await api('/api/taste/filter', 'aliastok')).body;
  for (const id of [nsync.Id, nSyncAlias.Id]) assert.ok(f.artistIds.includes(id), id);
  assert.ok(f.artistNames.includes("'N Sync") && f.artistNames.includes('*NSYNC'));
  for (let i = 0; i < 2; i++) assert.ok(!(await dj('aliastok')).body.tracks.some((x) => ["'N Sync", '*NSYNC'].includes(x.Artists[0])));
  await put('aliastok', { kind: 'artist', id: nsync.Id, value: 'normal' });
  // A choice stored under the alias's own key before the alias existed moves to George Strait.
  const db = openDb();
  db.prepare(`INSERT INTO taste_choices (user_id, kind, key, value, name, jellyfin_id) VALUES (?, 'artist', 'george strai', 'less', 'George Strai', ?)`).run(USERS.aliastok, straiAlias.Id);
  db.close();
  const after = (await api('/api/taste', 'aliastok')).body;
  assert.equal(after.artists.find((a) => a.name === 'George Strait')?.choice, 'less');
  const db2 = openDb();
  const rows = db2.prepare(`SELECT key, name, jellyfin_id FROM taste_choices WHERE user_id = ? AND kind = 'artist'`).all(USERS.aliastok);
  db2.close();
  assert.deepEqual(rows.map((r) => ({ ...r })), [{ key: 'george strait', name: 'George Strait', jellyfin_id: strait.Id }]);
  const lessF = (await api('/api/taste/filter', 'aliastok')).body.less;
  for (const id of [strait.Id, straiAlias.Id]) assert.ok(lessF.artistIds.includes(id), id);
});

// ---- Other is hidden ----

test('Other: not on the taste page, not choosable, and an old choice for it is ignored', async () => {
  const page = (await api('/api/taste', 'othertok')).body;
  assert.ok(page.genres.length && !page.genres.some((g) => g.key === 'other'), page.genres.map((g) => g.key).join());
  assert.ok(!page.otherGenres.some((g) => g.key === 'other'));
  assert.ok(page.genres.reduce((n, g) => n + g.share, 0) < 0.99, 'Other still counts in the total, so shares stay "of your plays"');
  assert.equal((await put('othertok', { kind: 'family', key: 'other', value: 'dislike' })).status, 400);
  assert.equal((await put('othertok', { kind: 'family', key: 'other', value: 'less' })).status, 400);
  // A choice stored before Other was hidden does nothing.
  const db = openDb();
  db.prepare(`INSERT INTO taste_choices (user_id, kind, key, value, name) VALUES (?, 'family', 'other', 'dislike', 'Other')`).run(USERS.othertok);
  db.close();
  const after = (await api('/api/taste', 'othertok')).body;
  assert.deepEqual(after.leftOut, []);
  assert.deepEqual((await api('/api/taste/filter', 'othertok')).body.families, []);
  let noiseSongs = 0;
  for (let i = 0; i < 3; i++) noiseSongs += (await dj('othertok')).body.tracks.filter((t) => t.Artists[0].startsWith('Noise')).length;
  assert.ok(noiseSongs > 0, 'songs in Other still play (Normal)');
});

// ---- All artists in sections ----

test('All artists: sections by family in the taste page order, each A–Z, Other last as "other"; search across all', async () => {
  const page = (await api('/api/taste', 'othertok')).body;
  const { body } = await api('/api/taste/artists', 'othertok');
  const keys = body.sections.map((x) => x.key);
  const pageOrder = [...page.genres, ...page.otherGenres].map((g) => g.key).filter((k) => keys.includes(k));
  assert.deepEqual(keys.slice(0, pageOrder.length), pageOrder, `${keys} vs ${pageOrder}`);
  assert.equal(keys.at(-1), 'other');
  assert.equal(keys[0], 'rock', 'their most played family first');
  for (const sec of body.sections) {
    const names = sec.artists.map((a) => a.name);
    assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' })), `${sec.key} A–Z`);
    if (sec.key === 'other') assert.ok(sec.artists.every((a) => a.family === null));
    else assert.ok(sec.artists.every((a) => a.family.key === sec.key), sec.key);
  }
  const other = body.sections.find((x) => x.key === 'other');
  assert.ok(other.name && other.artists.some((a) => a.name === 'Noise 01'));
  const names = allArtistNames(body);
  assert.equal(names.length, new Set(names).size, 'each artist once');
  assert.equal(body.total, names.length);
  const search = (await api('/api/taste/artists?q=noise', 'othertok')).body;
  assert.deepEqual(search.sections.map((x) => x.key), ['other']);
  assert.equal(search.total, 3);
  assert.deepEqual((await api('/api/taste/artists?q=zzzz', 'othertok')).body, { total: 0, sections: [] });
});

// ---- Less ----

test('Less: saved and shown for families, artists and songs; not in Left out; listed under the filter\'s less', async () => {
  const fam = await put('lessmixtok', { kind: 'family', key: 'metal', value: 'less' });
  assert.equal(fam.status, 200);
  assert.equal(fam.body.choice.value, 'less');
  await put('lessmixtok', { kind: 'artist', id: rap[0].Id, value: 'less' });
  await put('lessmixtok', { kind: 'song', id: named('Rock 01 song 1').Id, value: 'less' });
  const page = (await api('/api/taste', 'lessmixtok')).body;
  assert.equal(page.genres.find((g) => g.key === 'metal').choice, 'less');
  assert.equal(page.artists.find((a) => a.name === 'Rap 01').choice, 'less');
  assert.equal(page.artists.find((a) => a.name === 'Metal 01').choice, 'normal', 'the artist\'s own choice is still Normal');
  assert.deepEqual(page.leftOut, []);
  const f = (await api('/api/taste/filter', 'lessmixtok')).body;
  assert.deepEqual([f.artistIds, f.songIds, f.families], [[], [], []]);
  assert.deepEqual(f.less.families, ['metal']);
  assert.deepEqual(f.less.songIds, [named('Rock 01 song 1').Id]);
  assert.ok(f.less.artistNames.includes('Rap 01') && f.less.artistNames.includes('Metal 03'));
  assert.equal(f.lessKeep, 0.5);
});

test('Less: mixes and Discover never start from a Less family or artist; an artist on More still can', async () => {
  const mixes = (await api('/api/mixes', 'lessmixtok')).body.mixes;
  assert.ok(mixes.length > 0);
  const seeds = mixes.filter((m) => m.id !== 'discover').flatMap((m) => m.subtitle.replace(/ and more$/, '').split(', ').slice(0, 2));
  assert.ok(!seeds.some((n) => n.startsWith('Metal') || n === 'Rap 01'), seeds.join());
  // Sleep Token on More beats Metal on Less.
  await put('lessmixtok', { kind: 'artist', id: sleepToken.Id, value: 'more' });
  const db = openDb();
  db.prepare(`INSERT INTO taste_choices (user_id, kind, key, value, name) VALUES (?, 'artist', 'metal 01', 'more', 'Metal 01')`).run(USERS.lessmixtok);
  db.prepare('DELETE FROM daily_mixes WHERE user_id = ?').run(USERS.lessmixtok);
  db.close();
  const again = (await api('/api/mixes', 'lessmixtok')).body.mixes;
  const seeds2 = again.filter((m) => m.id !== 'discover').flatMap((m) => m.subtitle.replace(/ and more$/, '').split(', ').slice(0, 2));
  assert.ok(seeds2.includes('Metal 01'), `a More artist in a Less family seeds: ${seeds2}`);
  assert.ok(!seeds2.some((n) => /^Metal 0[2-9]/.test(n)), seeds2.join());
  await api('/api/taste', 'lessmixtok', { method: 'DELETE' });
});

test('Less: the DJ starts from a Less artist about half as often, and never says "You asked for more" for it (200 seeded sets)', async () => {
  await put('lesstok', { kind: 'artist', id: dubA.Id, value: 'less' });
  const first = { 'Dub A': 0, 'Dub B': 0 };
  const db = openDb();
  for (let i = 0; i < 200; i++) {
    db.prepare('DELETE FROM dj_history WHERE user_id = ?').run(USERS.lesstok);
    const { body } = await dj('lesstok');
    first[body.segments[0].artist]++;
    for (const sg of body.segments) assert.ok(!sg.reason.startsWith('You asked for more'), sg.reason);
  }
  db.close();
  const ratio = first['Dub B'] / first['Dub A'];
  assert.ok(ratio > 1.3 && ratio < 3.2, `Dub B started ${first['Dub B']} sets, Dub A ${first['Dub A']} (${ratio.toFixed(2)}x)`);
});

// ---- Upgrading a database from before Less ----

test('a database from before Less is upgraded: rows kept, Less can be saved, old "other" choices cleared', async () => {
  const oldDir = mkdtempSync(join(tmpdir(), 'twuanflix-taste-old-'));
  const old = new DatabaseSync(join(oldDir, 'twuanflix.db'));
  old.exec(`CREATE TABLE taste_choices (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('family', 'artist', 'song')), key TEXT NOT NULL,
    value TEXT NOT NULL CHECK (value IN ('more', 'dislike')), name TEXT NOT NULL, artist_name TEXT, mbid TEXT,
    jellyfin_id TEXT, mb_recording TEXT, tag_key TEXT, changed_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (user_id, kind, key))`);
  old.prepare(`INSERT INTO taste_choices (user_id, kind, key, value, name) VALUES (?, 'family', 'rock', 'dislike', 'Rock')`).run(USERS.othertok);
  old.prepare(`INSERT INTO taste_choices (user_id, kind, key, value, name) VALUES (?, 'family', 'other', 'more', 'Other')`).run(USERS.othertok);
  old.close();
  const keepDir = dataDir;
  await stopServer();
  dataDir = oldDir;
  try {
    await startServer();
    const page = (await api('/api/taste', 'othertok')).body;
    assert.deepEqual(page.leftOut.map((x) => x.name), ['Rock']);
    assert.equal((await put('othertok', { kind: 'family', key: 'rock', value: 'less' })).body.choice.value, 'less');
    const db = new DatabaseSync(join(oldDir, 'twuanflix.db'));
    assert.deepEqual(db.prepare('SELECT key, value FROM taste_choices ORDER BY key').all().map((r) => `${r.key}:${r.value}`), ['rock:less']);
    db.close();
  } finally {
    await stopServer();
    dataDir = keepDir;
    await startServer();
  }
});

test('an artist whose albums have no genre gets one from MusicBrainz, so a disliked family leaves them out (owner, Dec 18)', async () => {
  const names = (b) => b.tracks.map(mainOf);
  const before = await dj('baretok');
  assert.equal(before.status, 200);
  assert.ok(mbAsks.includes(`/ws/2/artist/${bareRapper.ProviderIds.MusicBrainzArtist}`), 'asked MusicBrainz by the artist id');
  assert.deepEqual(lastfmTagAsks, [], 'MusicBrainz knew, so Last.fm was not asked');
  const asksBefore = mbAsks.length;
  assert.ok(names(before.body).includes('Bare Rapper'), 'the untagged artist plays while Hip-Hop is allowed');
  const bareAt = names(before.body).indexOf('Bare Rapper');
  const around = names(before.body).slice(Math.max(0, bareAt - 1), bareAt + 2).filter((x) => x !== 'Bare Rapper');
  assert.ok(around.every((x) => x.startsWith('Rap ')), `placed in a hip-hop stretch: ${names(before.body).join(' | ')}`);
  assert.equal((await put('baretok', { kind: 'family', key: 'hiphop', value: 'dislike' })).status, 200);
  const after = await dj('baretok');
  assert.equal(after.status, 200);
  const played = names(after.body);
  assert.ok(played.length >= 20, `still a full set: ${played.length}`);
  assert.ok(!played.includes('Bare Rapper'), `Hip-Hop disliked: no untagged rapper. ${played.join(' | ')}`);
  assert.ok(!played.some((x) => x.startsWith('Rap ')), 'and no tagged rappers');
  assert.equal(mbAsks.length, asksBefore, 'the next set uses the saved genres, with no new lookups');
});

test('genres go album by album: a punk album MusicBrainz confirms is punk, a wrong tag follows the band (owner, Dec 18)', async () => {
  const albumIds = (name) => new Set(songs.filter((x) => x.Album === name).map((x) => x.Id));
  const punkDays = albumIds('Punk Days');
  const loudLive = albumIds('Loud Live');
  const first = await dj('albumtok');
  assert.equal(first.status, 200);
  // Library › Genres puts each album under its own family once MusicBrainz agrees with the tag.
  const fams = (await api('/api/music/genre-families', 'albumtok')).body.families;
  const albumsIn = (key) => (fams.find((f) => f.key === key)?.albums ?? []).map((a) => a.Name);
  // (Punk has one album here, under the 3 a family needs to show; it's out of Rock all the same.)
  assert.ok(mbAsks.some((x) => x.startsWith('/ws/2/release-group/')), 'asked MusicBrainz about the albums whose tags disagree');
  assert.ok(!albumsIn('rock').includes('Punk Days'), `rock: ${albumsIn('rock')}`);
  assert.ok(albumsIn('rock').includes('Loud Live'), `a death-metal tag MusicBrainz calls rock stays rock: ${albumsIn('metal')}`);
  assert.ok(!albumsIn('metal').includes('Loud Live'));
  assert.ok(albumsIn('rock').includes('Mixed Rocker LP'));
  // Punk disliked: Punk Days stays out, the band's rock albums (the live one too) still play.
  assert.equal((await put('albumtok', { kind: 'family', key: 'punk', value: 'dislike' })).status, 200);
  const sets = [];
  for (const q of ['', `?after=${mixedRocker.Id}`, `?after=${rock[0].Id}`]) sets.push(...(await dj('albumtok', q)).body.tracks);
  assert.ok(!sets.some((t) => punkDays.has(t.Id)), 'no songs from the disliked punk album');
  assert.ok(sets.some((t) => mainOf(t) === 'Mixed Rocker'), 'Mixed Rocker still plays');
  assert.ok(sets.some((t) => loudLive.has(t.Id)) || sets.filter((t) => mainOf(t) === 'Mixed Rocker').length >= 2, 'its rock albums still play');
  assert.equal((await put('albumtok', { kind: 'family', key: 'punk', value: 'normal' })).status, 200);
  // Rock disliked: the whole band goes, its punk album with it (the artist's own family is disliked).
  assert.equal((await put('albumtok', { kind: 'family', key: 'rock', value: 'dislike' })).status, 200);
  const noRock = [...(await dj('albumtok')).body.tracks, ...(await dj('albumtok', `?after=${calm[0].Id}`)).body.tracks];
  assert.ok(!noRock.some((t) => mainOf(t) === 'Mixed Rocker'), noRock.map(mainOf).join(' | '));
});
