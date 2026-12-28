// Radio from a song with no genre tags (owner's report, 2026-12-25: an untagged metal song's radio went
// on to country, pop and Christmas songs, because the app had nothing to go on and Jellyfin's InstantMix
// then picks from the whole library). The server now fills the radio from the seed's genre family.
// Fake Jellyfin (BaseItemDto shapes) and fake MusicBrainz (GET /ws/2/artist/<id>?inc=genres).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { freePort } from './free-port.mjs';

let n = 0;
const hid = () => (++n).toString(16).padStart(32, '0');
const mbid = (k) => `${String(k).repeat(8)}-${String(k).repeat(4)}-4${String(k).repeat(3)}-8${String(k).repeat(3)}-${String(k).repeat(12)}`;
const artists = [];
const albums = [];
const songs = [];
const ref = (a) => ({ Name: a.Name, Id: a.Id });
const artist = (Name) => { const a = { Id: hid(), Name, Type: 'MusicArtist' }; artists.push(a); return a; };
/** An album with 8 songs. `genres` [] = files without a genre tag. */
function album(a, Name, genres, artistMbid) {
  const al = { Id: hid(), Name, Type: 'MusicAlbum', AlbumArtist: a.Name, AlbumArtists: [ref(a)], Genres: genres, ProviderIds: artistMbid ? { MusicBrainzAlbumArtist: artistMbid } : {} };
  albums.push(al);
  for (let i = 1; i <= 8; i++) {
    songs.push({ Id: hid(), Name: `${Name} song ${i}`, Type: 'Audio', Album: Name, AlbumId: al.Id, AlbumPrimaryImageTag: 'tag', AlbumArtist: a.Name,
      AlbumArtists: [ref(a)], Artists: [a.Name], ArtistItems: [ref(a)], RunTimeTicks: 2000000000, ImageTags: {}, Genres: genres });
  }
  return al;
}

// The seed's band: nothing of theirs is tagged; MusicBrainz knows them as metalcore.
const teeth = artist('Baring Teeth');
const teethAlbum = album(teeth, 'Untagged Debut', [], mbid(1));
// A band nobody knows: no tags, and MusicBrainz has no genres for them.
const unknown = artist('Nobody Knows');
const unknownAlbum = album(unknown, 'Mystery', [], mbid(2));
// Metal bands; one of them also has a Christmas album.
const metal = ['Iron Anvil', 'Steel Choir', 'Black Harbor'].map(artist);
metal.forEach((a) => album(a, `${a.Name} LP`, ['Metalcore', 'Metal']));
album(metal[0], 'A Heavy Christmas', ['Metalcore']);
// Country and pop, which must stay out. The country singer's Christmas album too.
const country = ['Dusty Roads', 'Hank Miller'].map(artist);
country.forEach((a) => album(a, `${a.Name} LP`, ['Country']));
album(country[0], 'A Classic Christmas', ['Country']);
const pop = ['Shiny Star', 'Pop Idol'].map(artist);
pop.forEach((a) => album(a, `${a.Name} LP`, ['Pop']));
// A tagged country song: its radio is left to the app's genre radio, as before.
const taggedSong = songs.find((s) => s.Album === 'Hank Miller LP');

let up, mb, server, base;

before(async () => {
  up = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const q = u.searchParams;
    const send = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.headers.authorization?.match(/Token="(.*)"/)?.[1] !== 'tok') return send({}, 401);
    if (u.pathname === '/Users/Me') return send({ Id: 'bbbb0001', Name: 'Listener', Policy: { IsAdministrator: false } });
    if (u.pathname === '/Artists' || u.pathname === '/Artists/AlbumArtists') return send({ Items: artists });
    if (u.pathname !== '/Items') return send({}, 404);
    const fields = (q.get('Fields') ?? '').split(',');
    const shape = ({ Genres, ProviderIds, ...rest }) => ({ ...rest, ...(fields.includes('Genres') ? { Genres } : {}), ...(fields.includes('ProviderIds') && ProviderIds ? { ProviderIds } : {}) });
    if (q.get('Ids')) return send({ Items: [...songs, ...albums, ...artists].filter((x) => q.get('Ids').split(',').includes(x.Id)).map(shape) });
    if (q.get('IncludeItemTypes') === 'MusicAlbum') {
      const start = Number(q.get('StartIndex') ?? 0);
      return send({ Items: albums.slice(start, start + Number(q.get('Limit') ?? albums.length)).map(shape), TotalRecordCount: albums.length });
    }
    let list = songs;
    const ids = q.get('ArtistIds');
    if (ids) list = list.filter((s) => [...s.ArtistItems, ...s.AlbumArtists].some((a) => ids.split(',').includes(a.Id)));
    send({ Items: list.slice(0, Number(q.get('Limit') ?? 1e9)).map((s) => ({ ...shape(s), UserData: { PlayCount: 0, Played: false, IsFavorite: false } })) });
  });
  mb = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u.pathname === `/ws/2/artist/${mbid(1)}`) return send({ id: mbid(1), name: 'Baring Teeth', genres: [{ name: 'metalcore', count: 3 }, { name: 'metal', count: 1 }] });
    if (u.pathname === `/ws/2/artist/${mbid(2)}`) return send({ id: mbid(2), name: 'Nobody Knows', genres: [] });
    send({ error: 'Not Found' }, 404);
  });
  await Promise.all([up, mb].map((x) => new Promise((r) => x.listen(0, '127.0.0.1', r))));
  const port = await freePort();
  server = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    env: {
      ...process.env, PORT: String(port), DATA_DIR: mkdtempSync(join(tmpdir(), 'twuanflix-radio-family-')), LOG_LEVEL: 'silent',
      JELLYFIN_URL: `http://127.0.0.1:${up.address().port}`, MUSICBRAINZ_URL: `http://127.0.0.1:${mb.address().port}`,
      LISTENBRAINZ_URL: 'http://127.0.0.1:9', LISTENBRAINZ_LABS_URL: 'http://127.0.0.1:9', LASTFM_API_KEY: '', GENRE_CORRECTIONS_FILE: join(tmpdir(), 'no-such-corrections.json'),
    },
    stdio: 'inherit',
  });
  base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/api/health')).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
});

after(() => { server?.kill(); up?.close(); mb?.close(); });

const radio = async (seed) => {
  const res = await fetch(`${base}/api/radio/similar?seed=${seed}`, { headers: { Authorization: 'Bearer tok' } });
  return { status: res.status, body: await res.json() };
};
const metalNames = new Set(metal.map((a) => a.Name));
const onlyMetal = (body, what) => {
  assert.ok(body.similar.length >= 10, `${what}: enough songs that the app needs no fallback (${body.similar.length})`);
  for (const t of body.similar) assert.ok(metalNames.has(t.Artists[0]), `${what}: ${t.Name} by ${t.Artists[0]}`);
  assert.ok(new Set(body.similar.map((t) => t.Artists[0])).size >= 2, `${what}: more than one artist`);
  assert.ok(!body.similar.some((t) => /christmas/i.test(t.Album)), `${what}: no Christmas album`);
  assert.equal(new Set(body.similar.map((t) => t.Id)).size, body.similar.length, `${what}: no duplicates`);
};

test('radio from an untagged song stays in its family: metal only, no country, pop or Christmas songs', async () => {
  const seed = songs.find((s) => s.AlbumId === teethAlbum.Id);
  const { status, body } = await radio(seed.Id);
  assert.equal(status, 200);
  onlyMetal(body, 'song');
});

test('the same from the untagged album and from the untagged artist', async () => {
  onlyMetal((await radio(teethAlbum.Id)).body, 'album');
  onlyMetal((await radio(teeth.Id)).body, 'artist');
});

test('a tagged song is left to the app\'s genre radio, as before', async () => {
  assert.deepEqual((await radio(taggedSong.Id)).body, { similar: [], similarity: false });
});

test('a seed whose family nobody knows gets nothing from here (no guessing)', async () => {
  const seed = songs.find((s) => s.AlbumId === unknownAlbum.Id);
  assert.deepEqual((await radio(seed.Id)).body, { similar: [], similarity: false });
});
