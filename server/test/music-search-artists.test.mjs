// Music search finds artists that Lidarr's artist lookup misses:
// from the artist credited on album results, then from MusicBrainz's own artist search.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { startMockUpstreams } from './mock-upstreams.mjs';
import { freePort } from './free-port.mjs';

const KID = { Authorization: 'Bearer kidtok' };
const SHOWING_TEETH = '55555555-5555-4555-8555-000000000001';
let up, server, base;

const search = async (q) => {
  const res = await fetch(`${base}/api/search?q=${encodeURIComponent(q)}`, { headers: KID });
  return { status: res.status, body: await res.json() };
};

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
      LIDARR_URL: url,
      LIDARR_API_KEY: 'lidarr-key',
      MUSICBRAINZ_URL: url,
      DATA_DIR: mkdtempSync(join(tmpdir(), 'twuanflix-musicsearch-')),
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

test('an artist found only through their releases shows up as an artist (with an absolute picture)', async () => {
  const { status, body } = await search('Showing Teeth');
  assert.equal(status, 200);
  const artists = body.music.filter((m) => m.kind === 'artist');
  assert.deepEqual(artists.map((a) => a.title), ['Showing Teeth']);
  assert.equal(artists[0].foreignArtistId, SHOWING_TEETH);
  assert.equal(artists[0].imageUrl, 'http://img/st.jpg');
  // Their singles are still there too.
  assert.deepEqual(body.music.filter((m) => m.kind === 'album').map((a) => a.title), ['Labyrinth', 'RIP']);
});

test('an artist Lidarr knows nothing about comes from MusicBrainz, strong matches only', async () => {
  const { body } = await search('Tiny Obscure Band');
  const artists = body.music.filter((m) => m.kind === 'artist');
  assert.deepEqual(artists.map((a) => a.title), ['Tiny Obscure Band']);
  assert.equal(artists[0].disambiguation, 'Ohio punk band');
  assert.equal(artists[0].inLidarr, false);
});

test('the artist page works for an artist only MusicBrainz knows', async () => {
  const res = await fetch(`${base}/api/music/artist/44444444-4444-4444-8444-000000000001`, { headers: KID });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.artist.title, 'Tiny Obscure Band');
  assert.deepEqual(body.albums.map((a) => a.title), ['Basement Demos']);
});

test("requesting an artist Lidarr's database doesn't have fails with a plain reason", async () => {
  const res = await fetch(`${base}/api/requests/music`, {
    method: 'POST',
    headers: { Authorization: 'Bearer admintok', 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'artist', foreignId: '44444444-4444-4444-8444-000000000001', title: 'Tiny Obscure Band', artistName: 'Tiny Obscure Band' }),
  });
  const { request } = await res.json();
  assert.equal(request.status, 'failed');
  assert.match(request.error, /doesn't have this artist yet/);
});
