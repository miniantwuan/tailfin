// Library search tests: real Twuanflix server against the mock Jellyfin library.
// The mock matches searchTerm the way Jellyfin 10.10/10.11 does (Name contains, no artists).
// Run with: npm test
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { startMockUpstreams } from './mock-upstreams.mjs';
import { freePort } from './free-port.mjs';

let up, server, base;
const KID = { Authorization: 'Bearer kidtok' };

/** Runs a search and returns the library hits plus the Jellyfin calls it made. */
async function search(q) {
  const from = up.calls.length;
  const res = await fetch(`${base}/api/search?q=${encodeURIComponent(q)}`, { headers: KID });
  assert.equal(res.status, 200);
  const body = await res.json();
  const jf = up.calls.slice(from).filter((c) => c.path === '/Items' || c.path === '/Artists' || /^\/Users\/[^/]+\/Items$/.test(c.path));
  return { library: body.library, jf };
}

const names = (hits, type) => hits.filter((h) => h.type === type).map((h) => h.name);

before(async () => {
  up = await startMockUpstreams();
  const url = `http://127.0.0.1:${up.port}`;
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    env: {
      ...process.env,
      PORT: String(port),
      JELLYFIN_URL: url,
      SEERR_URL: url,
      SEERR_API_KEY: 'seerr-key',
      LIDARR_URL: url,
      LIDARR_API_KEY: 'lidarr-key',
      DATA_DIR: mkdtempSync(join(tmpdir(), 'twuanflix-test-')),
      LOG_LEVEL: 'silent',
    },
    stdio: 'inherit',
  });
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(base + '/api/health')).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Twuanflix server did not start');
});

after(() => {
  server?.kill();
  up?.close();
});

test('artists come back, first, even when dozens of songs match', async () => {
  const { library, jf } = await search('killers');
  assert.equal(library[0].type, 'MusicArtist');
  assert.equal(library[0].name, 'The Killers');
  assert.ok(names(library, 'MusicAlbum').includes('Killers'), 'album not crowded out by 41 matching songs');
  assert.ok(names(library, 'Movie').includes('Killers of the Flower Moon'), 'movies still included');
  // Order: artists, albums, songs, playlists, movies/series.
  const rank = { MusicArtist: 0, MusicAlbum: 1, Audio: 2, Playlist: 3, Movie: 4, Series: 4 };
  const ranks = library.map((h) => rank[h.type]);
  assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b));
  // Artists via /Artists (like jellyfin-web), the rest via /Items?userId=, never the legacy path.
  assert.ok(jf.some((c) => c.path === '/Artists' && c.query.searchTerm === 'killers'));
  assert.ok(jf.every((c) => c.path === '/Items' || c.path === '/Artists'));
  assert.ok(jf.every((c) => c.query.userId === 'bbbb2222'));
  assert.equal(jf.length, 5, 'single-word search is one parallel round of 5 requests');
});

test('artist search ignores accents', async () => {
  const { library } = await search('beyonce');
  assert.deepEqual(names(library, 'MusicArtist'), ['Beyoncé']);
});

for (const q of ['mr brightside killers', 'the killers mr brightside', 'killers mr. brightside', 'mr brightside']) {
  test(`"${q}" finds the song`, async () => {
    const { library, jf } = await search(q);
    const songs = names(library, 'Audio');
    assert.ok(songs.includes('Mr. Brightside'), `got ${JSON.stringify(songs)}`);
    if (q.includes('killers')) assert.ok(!songs.includes('Brightside Blues'), 'songs by other artists are filtered out');
    assert.ok(jf.length <= 8, `at most 8 Jellyfin requests, made ${jf.length}`);
  });
}

test('"hot fuss killers" finds the album', async () => {
  const { library } = await search('hot fuss killers');
  assert.ok(names(library, 'MusicAlbum').includes('Hot Fuss'));
});

test('no duplicate ids, even when both rounds find the same item', async () => {
  for (const q of ['killers', 'the killers mr brightside', 'killers live']) {
    const { library } = await search(q);
    const ids = library.map((h) => h.id.replace(/-/g, '').toLowerCase());
    assert.equal(new Set(ids).size, ids.length, `duplicates for "${q}"`);
  }
});

test('curly apostrophes from phone keyboards still match', async () => {
  const { library, jf } = await search('it’s blitz');
  assert.ok(names(library, 'MusicAlbum').includes("It's Blitz!"));
  assert.ok(jf.some((c) => c.query.searchTerm === "it's blitz"));
});
