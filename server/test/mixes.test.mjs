// Daily mixes and Discover, built from a user's Jellyfin play history plus Last.fm "similar artists".
// Fake Jellyfin (BaseItemDto shapes, UserData.PlayCount) and fake Last.fm (artist.getsimilar JSON,
// where `match` is a string and a single result can be an object instead of an array).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { freePort } from './free-port.mjs';

const TOKENS = { fantok: { Id: 'aaaa0001', Name: 'Fan' }, newtok: { Id: 'aaaa0002', Name: 'Newbie' } };
let n = 0;
const hid = () => (++n).toString(16).padStart(32, '0');
const artist = (Name, genre) => ({ Id: hid(), Name, Type: 'MusicArtist', genre });
const rock = ['Radiohead', 'The National', 'Interpol', 'Arcade Fire'].map((a) => artist(a, 'Rock'));
const electronic = ['Bonobo', 'Four Tet', 'Caribou'].map((a) => artist(a, 'Electronic'));
// Bonobo has a MusicBrainz id: ListenBrainz (free, no key) finds similar artists by it when Last.fm can't.
const BONOBO_MBID = '9a709693-b4f8-4da9-8cc1-038c911a61be';
electronic[0].ProviderIds = { MusicBrainzArtist: BONOBO_MBID };
const neverPlayed = artist('Editors', 'Rock'); // only reachable through Last.fm similarity
const guest = artist('Guest Singer', 'Pop'); // only on a Radiohead-credited album: must never leak in
const niche = artist('Niche Idol', 'J-Metal'); // Last.fm's similar artists are mostly ones the user doesn't own
const artists = [...rock, ...electronic, neverPlayed, guest, niche];
const ref = (a) => ({ Name: a.Name, Id: a.Id });
const songs = artists.filter((a) => a !== guest).flatMap((a) =>
  Array.from({ length: 15 }, (_, i) => ({
    Id: hid(), Name: `${a.Name} song ${i + 1}`, Type: 'Audio', Album: `${a.Name} LP`, AlbumId: hid(),
    AlbumPrimaryImageTag: 'tag', AlbumArtist: a.Name, AlbumArtists: [ref(a)], Artists: [a.Name], ArtistItems: [ref(a)],
    RunTimeTicks: 2000000000, ImageTags: {}, Genres: [a.genre],
  })),
);
const radioheadRef = ref(rock[0]);
// A track on a Radiohead-credited compilation by another artist (ArtistIds matches album artists too).
songs.push({ Id: hid(), Name: 'Guest track', Type: 'Audio', Album: 'Radiohead Presents', AlbumId: hid(), AlbumPrimaryImageTag: 'tag',
  AlbumArtist: 'Radiohead', AlbumArtists: [radioheadRef], Artists: ['Guest Singer'], ArtistItems: [ref(guest)], RunTimeTicks: 2000000000, ImageTags: {}, Genres: ['pop'] });
// Jellyfin 10.11 lists ArtistItems in database order: here the featured artist comes first.
songs.push({ Id: hid(), Name: 'Bonobo feat. Four Tet', Type: 'Audio', Album: 'Bonobo LP', AlbumId: hid(), AlbumPrimaryImageTag: 'tag',
  AlbumArtist: 'Bonobo', AlbumArtists: [ref(electronic[0])], Artists: ['Bonobo', 'Four Tet'], ArtistItems: [ref(electronic[1]), ref(electronic[0])], RunTimeTicks: 2000000000, ImageTags: {}, Genres: ['electronic'] });
// A short interlude by a top artist, played a lot: it must never land in a mix, Discover or the DJ.
const interlude = { Id: hid(), Name: 'Interlude (Ambient)', Type: 'Audio', Album: 'Radiohead LP', AlbumId: hid(), AlbumPrimaryImageTag: 'tag',
  AlbumArtist: 'Radiohead', AlbumArtists: [radioheadRef], Artists: ['Radiohead'], ArtistItems: [radioheadRef], RunTimeTicks: 450000000, ImageTags: {}, Genres: ['Rock'] };
songs.push(interlude);
// Live recordings by a top artist, played a lot: by title, and from a live album. Never in mixes or the DJ.
const liveSong = { ...interlude, Id: hid(), Name: 'Reckoner (Live at the Basement)', RunTimeTicks: 2400000000 };
const liveAlbumSong = { ...interlude, Id: hid(), Name: 'Nude', Album: 'Live in Berlin', RunTimeTicks: 2400000000 };
songs.push(liveSong, liveAlbumSong);
// Fan's listening: lots of Radiohead and Bonobo, some others; a few favorites.
const playCount = new Map();
const playSome = (name, count, howMany) => songs.filter((s) => s.Artists[0] === name).slice(0, howMany).forEach((s) => playCount.set(s.Id, count));
playSome('Radiohead', 40, 6); playCount.set(interlude.Id, 99); playCount.set(liveSong.Id, 99); playCount.set(liveAlbumSong.Id, 99); playSome('The National', 12, 4); playSome('Interpol', 5, 3);
playSome('Bonobo', 30, 5); playSome('Four Tet', 8, 3);
const favorites = new Set(songs.filter((s) => s.Artists[0] === 'Arcade Fire').slice(0, 2).map((s) => s.Id));

let up, lastfm, listenbrainz, server, base, serverNoKey, baseNoKey, serverLb, baseLb, serverLbOnly, baseLbOnly;
const calls = { jellyfin: [], lastfm: [], listenbrainz: [] };

function withUserData(s, user) {
  const pc = user === 'aaaa0001' ? playCount.get(s.Id) ?? 0 : 0;
  return { ...s, UserData: { PlayCount: pc, Played: pc > 0, IsFavorite: user === 'aaaa0001' && favorites.has(s.Id) } };
}

async function startServer(env) {
  const port = await freePort();
  const proc = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    env: { ...process.env, PORT: String(port), DATA_DIR: mkdtempSync(join(tmpdir(), 'twuanflix-mixes-')), LOG_LEVEL: 'silent', ...env },
    stdio: 'inherit',
  });
  return { proc, base: `http://127.0.0.1:${port}` };
}
async function waitFor(b) {
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(b + '/api/health')).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
}

before(async () => {
  up = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    const token = req.headers.authorization?.match(/Token="(.*)"/)?.[1];
    const me = TOKENS[token];
    if (!me) return send({}, 401);
    calls.jellyfin.push({ path: u.pathname, params: Object.fromEntries(u.searchParams), token });
    if (u.pathname === '/Users/Me') return send({ ...me, Policy: { IsAdministrator: false } });
    if (u.pathname === '/Artists') return send({ Items: artists.map(({ genre, ...a }) => a) });
    // Album artists only (radio splits combined credits into these).
    if (u.pathname === '/Artists/AlbumArtists') {
      const album = new Set(songs.flatMap((x) => (x.AlbumArtists ?? []).map((r) => r.Id)));
      return send({ Items: artists.filter((a) => album.has(a.Id)).map(({ genre, ...a }) => a) });
    }
    // Albums: Jellyfin builds an album's genres from its songs.
    if (u.pathname === '/Items' && u.searchParams.get('IncludeItemTypes') === 'MusicAlbum') {
      const byAlbum = new Map();
      for (const s of songs) {
        const al = byAlbum.get(s.AlbumId) ?? { Id: s.AlbumId, Name: s.Album, AlbumArtists: s.AlbumArtists, Genres: [] };
        for (const g of s.Genres ?? []) if (!al.Genres.includes(g)) al.Genres.push(g);
        byAlbum.set(s.AlbumId, al);
      }
      const all = [...byAlbum.values()];
      const start = Number(u.searchParams.get('StartIndex') ?? 0);
      const limit = Number(u.searchParams.get('Limit') ?? all.length);
      return send({ Items: all.slice(start, start + limit), TotalRecordCount: all.length });
    }
    if (u.pathname === '/Items') {
      let list = songs.map((s) => withUserData(s, me.Id));
      // Genres only come back when Fields asks for them.
      if (!(u.searchParams.get('Fields') ?? '').split(',').includes('Genres')) list = list.map(({ Genres, ...rest }) => rest);
      const f = u.searchParams.get('Filters');
      if (f === 'IsPlayed') list = list.filter((s) => s.UserData.Played).sort((a, b) => b.UserData.PlayCount - a.UserData.PlayCount);
      if (f === 'IsFavorite') list = list.filter((s) => s.UserData.IsFavorite);
      // With Ids, Jellyfin returns those items whatever their type (artists too).
      const only = u.searchParams.get('Ids');
      if (only) return send({ Items: [...list, ...artists.map(({ genre, ...a }) => a)].filter((s) => only.split(',').includes(s.Id)) });
      const ids = u.searchParams.get('ArtistIds');
      // Matches track artists AND album artists, like real Jellyfin.
      if (ids) list = list.filter((s) => [...s.ArtistItems, ...(s.AlbumArtists ?? [])].some((a) => ids.split(',').includes(a.Id)));
      // Real Jellyfin sorts by SortName when no SortBy is given, so a Limit cuts alphabetically.
      const sortBy = u.searchParams.get('SortBy') ?? '';
      if (sortBy.startsWith('PlayCount')) list.sort((a, b) => b.UserData.PlayCount - a.UserData.PlayCount || a.Name.localeCompare(b.Name));
      else if (sortBy !== 'Random' && f !== 'IsPlayed') list.sort((a, b) => a.Name.localeCompare(b.Name));
      return send({ Items: list.slice(0, Number(u.searchParams.get('Limit') ?? 1e9)) });
    }
    send({}, 404);
  });
  lastfm = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    calls.lastfm.push(Object.fromEntries(u.searchParams));
    const send = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u.searchParams.get('api_key') !== 'lfm-key') return send({ error: 10, message: 'Invalid API key' });
    const a = u.searchParams.get('artist');
    if (u.searchParams.get('method') === 'track.getsimilar') {
      if (a === 'Radiohead') return send({ similartracks: { track: [
        { name: 'Editors song 7', match: '1', artist: { name: 'Editors', mbid: '' } },
        { name: 'Some Song', match: '0.9', artist: { name: 'Not In Library', mbid: '' } },
        { name: 'Interpol song 3', match: '0.8', artist: { name: 'Interpol', mbid: '' } },
      ], '@attr': { artist: 'Radiohead' } } });
      return send({ error: 6, message: 'Track not found' });
    }
    if (a === 'Radiohead') return send({ similarartists: { artist: [
      { name: 'Editors', mbid: '', match: '0.91', url: 'x' },
      { name: 'Not In Library', mbid: '', match: '0.88', url: 'x' },
      { name: 'Interpol', mbid: '', match: '0.7', url: 'x' },
    ], '@attr': { artist: 'Radiohead' } } });
    if (a === 'Niche Idol') return send({ similarartists: { artist: [
      { name: 'Unowned Band', mbid: '', match: '0.9', url: 'x' },
      { name: 'The National', mbid: '', match: '0.3', url: 'x' },
    ], '@attr': { artist: 'Niche Idol' } } });
    if (a === 'Unowned Band') return send({ similarartists: { artist: [
      { name: 'Interpol', mbid: '', match: '0.8', url: 'x' },
      { name: 'Niche Idol', mbid: '', match: '0.7', url: 'x' },
    ], '@attr': { artist: 'Unowned Band' } } });
    if (a === 'Bonobo') return send({ similarartists: { artist: { name: 'Caribou', mbid: '', match: '0.8', url: 'x' }, '@attr': { artist: 'Bonobo' } } });
    return send({ error: 6, message: 'The artist you supplied could not be found' });
  });
  // ListenBrainz as it answers live (2026-12-18). Labs similar-artists: scored, best first. Main API
  // lb-radio: keyed by artist id in id order, no score.
  listenbrainz = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    calls.listenbrainz.push(u.pathname);
    const send = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    const id = (n) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
    if (u.pathname === '/labs/similar-artists/json') {
      if (!u.searchParams.get('algorithm')) return send('bad request', 400);
      if (u.searchParams.get('artist_mbids') !== BONOBO_MBID) return send([]);
      const a = (name, mbid, score) => ({ artist_mbid: mbid, name, comment: '', type: 'Group', gender: null, score, reference_mbid: BONOBO_MBID });
      return send([a('Four Tet', id(3), 800), a('Not In Library', id(2), 400), a('Caribou', id(1), 80)]);
    }
    if (u.pathname !== `/1/lb-radio/artist/${BONOBO_MBID}`) return send({});
    const rec = (name, mbid) => ({ recording_mbid: `r-${name}`, similar_artist_mbid: mbid, similar_artist_name: name, total_listen_count: 10 });
    send({
      [id(1)]: [rec('Caribou', id(1))],
      [id(2)]: [rec('Not In Library', id(2))],
      [id(3)]: [rec('Four Tet', id(3))],
      [BONOBO_MBID]: [rec('Bonobo', BONOBO_MBID)],
    });
  });
  await Promise.all([up, lastfm, listenbrainz].map((x) => new Promise((r) => x.listen(0, '127.0.0.1', r))));
  const jf = `http://127.0.0.1:${up.address().port}`;
  ({ proc: server, base } = await startServer({ JELLYFIN_URL: jf, LASTFM_API_KEY: 'lfm-key', LASTFM_URL: `http://127.0.0.1:${lastfm.address().port}`, MUSICBRAINZ_URL: 'http://127.0.0.1:9', LISTENBRAINZ_URL: 'http://127.0.0.1:9', LISTENBRAINZ_LABS_URL: 'http://127.0.0.1:9' }));
  ({ proc: serverNoKey, base: baseNoKey } = await startServer({ JELLYFIN_URL: jf, MUSICBRAINZ_URL: 'http://127.0.0.1:9', LISTENBRAINZ_URL: 'http://127.0.0.1:9', LISTENBRAINZ_LABS_URL: 'http://127.0.0.1:9' }));
  ({ proc: serverLb, base: baseLb } = await startServer({ JELLYFIN_URL: jf, MUSICBRAINZ_URL: 'http://127.0.0.1:9', LISTENBRAINZ_URL: `http://127.0.0.1:${listenbrainz.address().port}`, LISTENBRAINZ_LABS_URL: `http://127.0.0.1:${listenbrainz.address().port}/labs` }));
  ({ proc: serverLbOnly, base: baseLbOnly } = await startServer({ JELLYFIN_URL: jf, MUSICBRAINZ_URL: 'http://127.0.0.1:9', LISTENBRAINZ_URL: `http://127.0.0.1:${listenbrainz.address().port}`, LISTENBRAINZ_LABS_URL: 'http://127.0.0.1:9' }));
  await Promise.all([waitFor(base), waitFor(baseNoKey), waitFor(baseLb), waitFor(baseLbOnly)]);
});

after(() => {
  server?.kill(); serverNoKey?.kill(); serverLb?.kill(); serverLbOnly?.kill(); up?.close(); lastfm?.close(); listenbrainz?.close();
});

const getMixes = async (b, token = 'fantok', q = '') => {
  const res = await fetch(`${b}/api/mixes${q}`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, body: await res.json() };
};
// Main artist = first name in Artists (tag order), as the server decides it.
const artistOf = (t) => t.Artists?.[0] ?? t.ArtistItems[0].Name;

test('a listener gets daily mixes by genre, plus Discover', async () => {
  const { status, body } = await getMixes(base);
  assert.equal(status, 200);
  assert.equal(body.similarity, true);
  const ids = body.mixes.map((m) => m.id);
  assert.ok(ids.includes('daily-1') && ids.includes('daily-2'), ids.join());
  const rockMix = body.mixes.find((m) => m.tracks.some((t) => artistOf(t) === 'Radiohead'));
  const elecMix = body.mixes.find((m) => m.tracks.some((t) => artistOf(t) === 'Bonobo'));
  assert.notEqual(rockMix.id, elecMix.id, 'rock and electronic are separate mixes');
  assert.match(rockMix.subtitle, /Radiohead/);
  assert.ok(rockMix.tracks.every((t) => t.Genres.includes('Rock')), 'rock mix stays rock');
});

test('similar artists from Last.fm join a mix only if the user owns them', async () => {
  const { body } = await getMixes(base);
  const all = body.mixes.flatMap((m) => m.tracks.map(artistOf));
  assert.ok(all.includes('Editors'), 'Editors (never played, similar to Radiohead) is in');
  assert.ok(!all.includes('Not In Library'));
});

test('mixes play well: no artist twice in a row, at most 6 songs each, no duplicates', async () => {
  const { body } = await getMixes(base);
  for (const m of body.mixes.filter((x) => x.id.startsWith('daily'))) {
    const names = m.tracks.map(artistOf);
    for (let i = 1; i < names.length; i++) if (names[i] === names[i - 1]) {
      // Allowed only when nothing else was left to choose from.
      assert.ok(names.slice(i).every((x) => x === names[i]), `${m.id}: ${names[i]} twice in a row at ${i}`);
    }
    const counts = names.reduce((c, x) => c.set(x, (c.get(x) ?? 0) + 1), new Map());
    assert.ok(Math.max(...counts.values()) <= 6, `${m.id}: ${JSON.stringify([...counts])}`);
    assert.equal(new Set(m.tracks.map((t) => t.Id)).size, m.tracks.length);
  }
});

test("Discover only has songs they've never played, and none from today's mixes", async () => {
  const { body } = await getMixes(base);
  const discover = body.mixes.find((m) => m.id === 'discover');
  assert.ok(discover, 'Discover exists');
  assert.ok(discover.tracks.every((t) => (t.UserData?.PlayCount ?? 0) === 0));
  const inMixes = new Set(body.mixes.filter((m) => m.id !== 'discover').flatMap((m) => m.tracks.map((t) => t.Id)));
  assert.ok(discover.tracks.every((t) => !inMixes.has(t.Id)));
});

test('mixes stay the same all day, and Last.fm is asked once per artist', async () => {
  const before = calls.lastfm.length;
  const a = await getMixes(base);
  const b = await getMixes(base, 'fantok', '?refresh=1');
  assert.deepEqual(a.body.mixes.map((m) => m.tracks.map((t) => t.Id)), b.body.mixes.map((m) => m.tracks.map((t) => t.Id)));
  assert.equal(calls.lastfm.length, before, 'cached: no new Last.fm calls');
});

test('Jellyfin is always asked as the user, never with another token', async () => {
  assert.ok(calls.jellyfin.filter((c) => c.path !== '/Users/Me').every((c) => c.params.userId === 'aaaa0001' || c.params.userId === 'aaaa0002'));
  assert.ok(calls.jellyfin.filter((c) => c.params.userId === 'aaaa0001').every((c) => c.token === 'fantok'));
});

test('without a Last.fm key, mixes still work from genres', async () => {
  const { status, body } = await getMixes(baseNoKey);
  assert.equal(status, 200);
  assert.equal(body.similarity, false);
  assert.ok(body.mixes.filter((m) => m.id.startsWith('daily')).length >= 2);
  const all = body.mixes.flatMap((m) => m.tracks.map(artistOf));
  assert.ok(!all.includes('Not In Library'));
});

test('someone who has never played anything gets no mixes (the app hides the section)', async () => {
  const { status, body } = await getMixes(base, 'newtok');
  assert.equal(status, 200);
  assert.deepEqual(body.mixes, []);
});

const radio = async (b, seed, token = 'fantok') => {
  const res = await fetch(`${b}/api/radio/similar?seed=${seed}`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, body: await res.json() };
};
const radioheadSong = songs.find((s) => s.Name === 'Radiohead song 1');

test('radio from a song: Last.fm\'s similar songs first, then similar artists, never the seed artist', async () => {
  const { status, body } = await radio(base, radioheadSong.Id);
  assert.equal(status, 200);
  assert.equal(body.similarity, true);
  const names = body.similar.map((t) => t.Name);
  assert.deepEqual(names.slice(0, 2), ['Editors song 7', 'Interpol song 3'], 'named similar songs come first, in order');
  assert.ok(body.similar.every((t) => t.ArtistItems[0].Name !== 'Radiohead'));
  assert.ok(body.similar.every((t) => ['Editors', 'Interpol'].includes(t.ArtistItems[0].Name)), 'only owned similar artists');
  assert.equal(new Set(body.similar.map((t) => t.Id)).size, body.similar.length, 'no duplicates');
});

test('radio from an artist works too', async () => {
  const radiohead = artists.find((a) => a.Name === 'Radiohead');
  const { body } = await radio(base, radiohead.Id);
  assert.ok(body.similar.length >= 10);
  assert.ok(body.similar.every((t) => t.ArtistItems[0].Name !== 'Radiohead'));
});

test('without Last.fm or ListenBrainz, radio similarity is empty so the app uses its genre radio', async () => {
  const { status, body } = await radio(baseNoKey, radioheadSong.Id);
  assert.equal(status, 200);
  assert.deepEqual(body, { similar: [], similarity: false });
});

test('without Last.fm, ListenBrainz gives radio its similar artists by MusicBrainz id', async () => {
  const bonobo = artists.find((a) => a.Name === 'Bonobo');
  const { status, body } = await radio(baseLb, bonobo.Id);
  assert.equal(status, 200);
  assert.equal(body.similarity, true);
  const names = new Set(body.similar.map(artistOf));
  assert.ok(names.has('Caribou') && names.has('Four Tet'), [...names].join());
  assert.ok(!names.has('Bonobo') && !names.has('Not In Library'), [...names].join());
  assert.ok(calls.listenbrainz.length && calls.listenbrainz.every((c) => c === '/labs/similar-artists/json'), 'the scored list is enough');
  const asked = calls.listenbrainz.length;
  await radio(baseLb, bonobo.Id);
  assert.equal(calls.listenbrainz.length, asked, 'saved: no second lookup');
});

test("ListenBrainz's scores order the similar artists, most similar first", async () => {
  const { body } = await radio(baseLb, artists.find((a) => a.Name === 'Bonobo').Id);
  const count = (n) => body.similar.filter((t) => artistOf(t) === n).length;
  assert.ok(count('Four Tet') > 0 && count('Caribou') > 0);
  assert.equal(artistOf(body.similar[0]), 'Four Tet', 'the closest artist opens');
});

test("when ListenBrainz's scored list is down, radio uses its main API instead", async () => {
  const { body } = await radio(baseLbOnly, artists.find((a) => a.Name === 'Bonobo').Id);
  const names = new Set(body.similar.map(artistOf));
  assert.ok(names.has('Caribou') && names.has('Four Tet'), [...names].join());
  assert.ok(!names.has('Bonobo'));
  assert.ok(calls.listenbrainz.includes(`/1/lb-radio/artist/${BONOBO_MBID}`));
});

test('a bad seed id is rejected', async () => {
  assert.equal((await radio(base, 'not-an-id')).status, 400);
});

test('songs credited only through an album artist never leak into mixes or radio', async () => {
  const { body } = await getMixes(base);
  const all = body.mixes.flatMap((m) => m.tracks.map((t) => t.Name));
  assert.ok(!all.includes('Guest track'), 'compilation guest track stayed out');
  const r = await radio(base, artists.find((a) => a.Name === 'Editors').Id);
  assert.ok(!r.body.similar.some((t) => t.Name === 'Guest track'));
});

test('a song with a featured artist counts for its main artist', async () => {
  const { body } = await getMixes(base);
  const feat = body.mixes.flatMap((m) => m.tracks).find((t) => t.Name === 'Bonobo feat. Four Tet');
  if (feat) {
    // It sits in the electronic mix, which is built around Bonobo.
    const mix = body.mixes.find((m) => m.tracks.includes(feat) || m.tracks.some((t) => t.Id === feat.Id));
    assert.match(mix.subtitle, /Bonobo/);
  }
});

test('radio for a niche artist looks one step further when few similar artists are owned', async () => {
  const { body } = await radio(base, niche.Id);
  const byArtist = body.similar.reduce((c, t) => c.set(artistOf(t), (c.get(artistOf(t)) ?? 0) + 1), new Map());
  assert.ok(byArtist.get('The National') > 0, 'direct match is in');
  assert.ok(byArtist.get('Interpol') > 0, 'reached through Unowned Band');
  assert.ok(!byArtist.has('Niche Idol'), 'never the seed artist');
  assert.ok(byArtist.get('The National') > 8, 'with few matches, more than 8 songs each');
});

// ---- DJ ----
const getDj = async (b, token = 'fantok', q = '') => {
  const res = await fetch(`${b}/api/dj${q}`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, body: await res.json() };
};

test('the DJ weaves related artists the user owns: never one artist twice in a row, 2 songs each at most', async () => {
  const { status, body } = await getDj(base);
  assert.equal(status, 200);
  assert.ok(body.tracks.length >= 10, `got ${body.tracks.length} songs`);
  const ids = body.tracks.map((t) => t.Id);
  assert.equal(new Set(ids).size, ids.length, 'no song twice');
  const names = body.tracks.map(artistOf);
  for (let i = 1; i < names.length; i++) {
    // Only allowed when nothing else was left to play.
    if (names[i] === names[i - 1]) assert.ok(names.slice(i).every((n) => n === names[i]), `${names[i]} twice in a row at ${i}: ${names.join(' | ')}`);
  }
  // No "A, B, A" either (the owner heard that): only when the remaining songs leave no choice.
  for (let i = 2; i < names.length; i++) {
    if (names[i] === names[i - 2] && new Set(names.slice(i - 2)).size > 2) assert.fail(`${names[i]}, ${names[i - 1]}, ${names[i]} at ${i}: ${names.join(' | ')}`);
  }
  const perArtist = names.reduce((m, n) => m.set(n, (m.get(n) ?? 0) + 1), new Map());
  assert.ok([...perArtist.values()].every((n) => n <= 2), JSON.stringify([...perArtist]));
  // One segment per artist, at the song where they first come in.
  assert.equal(body.segments.length, perArtist.size);
  for (const seg of body.segments) {
    assert.equal(names.indexOf(seg.artist), seg.start, `${seg.artist} comes in at ${seg.start}`);
    assert.match(seg.reason, /^(One you play a lot|Similar to .+|Something new for you|You asked for more .+)$/);
  }
  assert.ok(!names.some((n) => ['Not In Library', 'Guest Singer'].includes(n)), 'only owned track artists');
  assert.ok(body.lastArtistId);
});

test('asking the DJ for more skips the songs it just played and carries on from the last artist', async () => {
  const first = await getDj(base);
  const more = await getDj(base, 'fantok', `?after=${first.body.lastArtistId}`);
  assert.equal(more.status, 200);
  const before = new Set(first.body.tracks.map((t) => t.Id));
  assert.ok(more.body.tracks.every((t) => !before.has(t.Id)), 'nothing repeated from the last set');
  const lastName = first.body.tracks.map(artistOf).at(-1);
  assert.notEqual(more.body.tracks.map(artistOf)[0], lastName, 'moves on to another artist');
});

test('the DJ works without Last.fm (same-genre favourites), and is empty for new listeners', async () => {
  const plain = await getDj(baseNoKey);
  assert.equal(plain.status, 200);
  assert.ok(plain.body.tracks.length >= 6);
  assert.equal(plain.body.similarity, false);
  const fresh = await getDj(base, 'newtok');
  assert.deepEqual(fresh.body.tracks, []);
  assert.equal((await getDj(base, 'fantok', '?after=nope')).status, 400);
});

test('interludes never land in mixes or the DJ', async () => {
  const { body } = await getMixes(base, 'fantok', '?refresh=1');
  assert.ok(body.mixes.every((m) => m.tracks.every((t) => t.Id !== interlude.Id)), 'not in mixes');
  for (let i = 0; i < 5; i++) {
    const dj = await getDj(base);
    assert.ok(dj.body.tracks.every((t) => t.Id !== interlude.Id), 'not in the DJ');
  }
});

test('live recordings never land in mixes or the DJ', async () => {
  const { body } = await getMixes(base, 'fantok', '?refresh=1');
  const banned = new Set([liveSong.Id, liveAlbumSong.Id]);
  assert.ok(body.mixes.every((m) => m.tracks.every((t) => !banned.has(t.Id))), 'not in mixes');
  for (let i = 0; i < 5; i++) {
    const dj = await getDj(base);
    assert.ok(dj.body.tracks.every((t) => !banned.has(t.Id)), 'not in the DJ');
  }
});

test('without Last.fm, mixes reach artists in the same family they have never played', async () => {
  const { body } = await getMixes(baseNoKey);
  const rockMix = body.mixes.find((m) => m.tracks.some((t) => artistOf(t) === 'Radiohead'));
  assert.ok(rockMix, 'there is a rock mix');
  // Editors is rock but never played: before, a mix without Last.fm only used the top artists.
  assert.ok(rockMix.tracks.some((t) => artistOf(t) === 'Editors'), 'a never-played rock artist joins the rock mix');
  assert.ok(!rockMix.tracks.some((t) => ['Bonobo', 'Four Tet', 'Caribou'].includes(artistOf(t))), 'electronic stays out of the rock mix');
});

test('Library genres are worked out on the server: families with their albums and artists', async () => {
  const res = await fetch(`${base}/api/music/genre-families`, { headers: { Authorization: 'Bearer fantok' } });
  assert.equal(res.status, 200);
  const { families } = await res.json();
  const rock = families.find((f) => f.key === 'rock');
  const electronic = families.find((f) => f.key === 'electronic');
  assert.ok(rock && electronic, families.map((f) => f.key).join());
  assert.ok(rock.artists.some((a) => a.Name === 'Radiohead'));
  assert.ok(!rock.artists.some((a) => ['Bonobo', 'Four Tet', 'Caribou'].includes(a.Name)), 'electronic artists stay out of Rock');
  assert.equal(rock.albumCount, rock.albums.length);
  assert.ok(rock.albums.every((a) => a.Type === 'MusicAlbum' && a.Id && a.Name && !('Genres' in a)));
  assert.ok(families.every((f) => f.albumCount >= 3), 'small families are left out');
  assert.equal((await fetch(`${base}/api/music/genre-families`)).status, 401);
});
