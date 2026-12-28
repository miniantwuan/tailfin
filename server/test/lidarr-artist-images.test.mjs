// Images on the artist page and in search must be absolute http(s) URLs the phone can load.
// Owner bug: after requesting an album from an artist's page, every picture disappeared, because
// the artist was now tracked by Lidarr, and for tracked items Lidarr's API returns `url` as a
// path on Lidarr itself and has no images at all for albums an artist refresh just added.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { startMockUpstreams } from './mock-upstreams.mjs';
import { freePort } from './free-port.mjs';

const RADIOHEAD = 'a74b1b7f-71a5-4011-9441-d0b5e4122711';
const OK_COMPUTER = '0b6b4ba0-d36f-47bd-b4ea-6a5b91842d29';
const MOON = '33333333-3333-4333-8333-000000000001';
const IN_LIDARR_ARTIST = '11111111-1111-4111-8111-111111111111';
const KID = { Authorization: 'Bearer kidtok' };
const ADMIN = { Authorization: 'Bearer admintok' };
const caa = (id) => `https://coverartarchive.org/release-group/${id}/front-250`;

let up, server, base;

async function api(path, { method = 'GET', headers = KID, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

/** Every imageUrl anywhere in a response. */
function imageUrls(value, out = []) {
  if (Array.isArray(value)) value.forEach((v) => imageUrls(v, out));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === 'imageUrl') out.push(v);
      else imageUrls(v, out);
    }
  }
  return out;
}
const assertAllAbsolute = (body) => {
  for (const u of imageUrls(body)) {
    if (u === undefined) continue;
    assert.match(u, /^https?:\/\//, `relative or local image URL leaked: ${u}`);
  }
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

test('tracked artist with only local covers: no relative URLs; albums fall back to Cover Art Archive', async () => {
  // Lidarr's stored images are gone; only its disk cache has files, so the API lists them with
  // remoteUrl = a local file path and url = /MediaCover/... (MediaCoverService.PopulateCoverWithCache).
  const band = up.state.lidarr.artists.find((a) => a.id === 7);
  const saved = band.images;
  band.images = [];
  up.state.lidarrDiskCovers = { 'artist:7': ['poster', 'fanart'], 'album:72': ['cover'] };
  try {
    const raw = await fetch(`http://127.0.0.1:${up.port}/api/v1/artist?mbId=${IN_LIDARR_ARTIST}`).then((r) => r.json());
    assert.equal(raw[0].images[0].remoteUrl, '/config/MediaCover/7/poster.jpg', 'mock models the disk-cache case');

    const { status, body } = await api(`/api/music/artist/${IN_LIDARR_ARTIST}`);
    assert.equal(status, 200);
    assertAllAbsolute(body);
    assert.equal(body.artist.imageUrl, undefined, 'no usable photo and none seen before: no image rather than a broken one');
    const byTitle = Object.fromEntries(body.albums.map((a) => [a.title, a]));
    assert.equal(byTitle['Old One'].imageUrl, 'http://img/old.jpg', 'remoteUrl still used when it is http');
    assert.equal(byTitle['New Live One'].imageUrl, caa('22222222-2222-4222-8222-000000000002'));
  } finally {
    band.images = saved;
    up.state.lidarrDiskCovers = undefined;
  }
});

test("owner's repro: artist page keeps its pictures after requesting an album", async () => {
  // 1. Artist not in Lidarr yet: lookup + MusicBrainz.
  const first = await api(`/api/music/artist/${RADIOHEAD}`);
  assert.equal(first.status, 200);
  assert.equal(first.body.artist.inLidarr, false);
  assert.equal(first.body.artist.imageUrl, 'http://img/r.jpg');
  assertAllAbsolute(first.body);
  assert.ok(first.body.albums.every((a) => a.imageUrl === caa(a.foreignId)));

  // 2. Request the album (admin, so it goes straight to Lidarr). Worst case: Lidarr's copy of the
  // new artist has no images yet, and the refresh adds albums without images.
  up.state.lidarrArtistNoImages = true;
  try {
    const req = await api('/api/requests/music', {
      method: 'POST',
      headers: ADMIN,
      body: { kind: 'album', foreignId: OK_COMPUTER, title: 'OK Computer', artistName: 'Radiohead' },
    });
    assert.equal(req.status, 201);
    assert.notEqual(req.body.request.status, 'failed', req.body.request.error);
  } finally {
    up.state.lidarrArtistNoImages = false;
  }

  // 3. The app refetches; now it's Lidarr's own list.
  const callsBefore = up.calls.length;
  const second = await api(`/api/music/artist/${RADIOHEAD}`);
  assert.equal(second.status, 200);
  assert.equal(second.body.artist.inLidarr, true);
  assertAllAbsolute(second.body);
  assert.equal(second.body.artist.imageUrl, 'http://img/r.jpg', 'photo remembered from the lookup');
  const byId = Object.fromEntries(second.body.albums.map((a) => [a.foreignId, a]));
  assert.equal(byId[OK_COMPUTER].imageUrl, caa(OK_COMPUTER));
  assert.equal(byId[MOON].imageUrl, caa(MOON));
  assert.ok(second.body.albums.every((a) => a.imageUrl), 'every album has a picture');

  // No extra upstream calls for the pictures: just /artist?mbId= and /album?artistId=.
  const lidarrCalls = up.calls.slice(callsBefore).filter((c) => c.path.startsWith('/api/v1/'));
  assert.deepEqual(lidarrCalls.map((c) => c.path), ['/api/v1/artist', '/api/v1/album']);
});

test('search results never carry relative image URLs, even for tracked artists', async () => {
  const { status, body } = await api('/api/search?q=radiohead');
  assert.equal(status, 200);
  assertAllAbsolute(body.music);
  const artist = body.music.find((m) => m.kind === 'artist');
  assert.equal(artist.inLidarr, true, 'Radiohead was added in the previous test');
  assert.equal(artist.imageUrl, 'http://img/r.jpg');
  const album = body.music.find((m) => m.kind === 'album');
  assert.match(album.imageUrl, /^https:\/\/coverartarchive\.org\//);
});
