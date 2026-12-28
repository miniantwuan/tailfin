// GET /api/music/artist/:foreignArtistId: an artist's albums, for requesting a single album.
// Real Twuanflix server against mock upstreams (Lidarr + MusicBrainz in mock-upstreams.mjs).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { startMockUpstreams } from './mock-upstreams.mjs';
import { freePort } from './free-port.mjs';

const RADIOHEAD = 'a74b1b7f-71a5-4011-9441-d0b5e4122711';
const IN_LIDARR_ARTIST = '11111111-1111-4111-8111-111111111111';
const UNKNOWN = '99999999-9999-4999-8999-999999999999';
const KID = { Authorization: 'Bearer kidtok' };

let up, server, base;

async function api(path, headers = KID) {
  const res = await fetch(base + path, { headers });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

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

test('artist page needs a Jellyfin token', async () => {
  assert.equal((await api(`/api/music/artist/${RADIOHEAD}`, {})).status, 401);
});

test('MusicBrainz down: falls back to Lidarr album search and flags the list incomplete', async () => {
  // Runs before anything caches Radiohead's MusicBrainz data.
  up.state.musicBrainzDown = true;
  try {
    const { status, body } = await api(`/api/music/artist/${RADIOHEAD}`);
    assert.equal(status, 200);
    assert.equal(body.incomplete, true);
    assert.deepEqual(body.albums.map((a) => [a.title, a.inLidarr]), [['OK Computer', false]]);
    assert.equal(up.calls.findLast((c) => c.path === '/api/v1/album/lookup').query.term, 'Radiohead');
  } finally {
    up.state.musicBrainzDown = false;
  }
});

test('artist not in Lidarr: albums from MusicBrainz, newest first, none in Lidarr', async () => {
  const { status, body } = await api(`/api/music/artist/${RADIOHEAD.toUpperCase()}`);
  assert.equal(status, 200);
  assert.equal(body.artist.kind, 'artist');
  assert.equal(body.artist.foreignId, RADIOHEAD);
  assert.equal(body.artist.title, 'Radiohead');
  assert.equal(body.artist.overview, 'English rock band.');
  assert.equal(body.artist.inLidarr, false);
  assert.equal(body.incomplete, undefined);

  assert.deepEqual(
    body.albums.map((a) => a.title),
    ['A Moon Shaped Pool', 'I Might Be Wrong', 'OK Computer', 'Creep', 'Untitled demo'],
  );
  assert.ok(body.albums.every((a) => a.kind === 'album' && a.inLidarr === false));
  assert.ok(body.albums.every((a) => a.artistName === 'Radiohead' && a.foreignArtistId === RADIOHEAD));
  const live = body.albums.find((a) => a.title === 'I Might Be Wrong');
  assert.equal(live.albumType, 'Album');
  assert.deepEqual(live.secondaryTypes, ['Live']);
  assert.equal(live.year, 2001);
  assert.equal(body.albums.find((a) => a.title === 'Creep').albumType, 'Single');
  const undated = body.albums.at(-1);
  assert.equal(undated.albumType, 'Other');
  assert.equal(undated.year, undefined);

  // MusicBrainz etiquette: User-Agent, JSON, only release groups with official releases.
  const mb = up.calls.findLast((c) => c.path === '/ws/2/release-group');
  assert.match(mb.headers['user-agent'], /^Tailfin\/.+\(.+\)$/);
  assert.equal(mb.query.fmt, 'json');
  assert.equal(mb.query['release-group-status'], 'website-default');
  assert.equal(mb.query.artist, RADIOHEAD);
  // Lidarr was asked via its MusicBrainz-id lookup with the API key.
  const lookup = up.calls.find((c) => c.path === '/api/v1/artist/lookup');
  assert.equal(lookup.query.term, `lidarr:${RADIOHEAD}`);
  assert.equal(lookup.headers['x-api-key'], 'lidarr-key');
});

test('repeat visits are served from cache (MusicBrainz is rate limited)', async () => {
  const before = up.calls.filter((c) => c.path === '/ws/2/release-group').length;
  assert.equal((await api(`/api/music/artist/${RADIOHEAD}`)).status, 200);
  assert.equal(up.calls.filter((c) => c.path === '/ws/2/release-group').length, before);
});

test("artist in Lidarr: Lidarr's own album list; only monitored albums count as in Lidarr", async () => {
  const mbBefore = up.calls.filter((c) => c.path === '/ws/2/release-group').length;
  const { status, body } = await api(`/api/music/artist/${IN_LIDARR_ARTIST}`);
  assert.equal(status, 200);
  assert.equal(body.artist.inLidarr, true);
  assert.equal(body.artist.overview, 'Already on the server.');
  assert.equal(body.artist.imageUrl, 'http://img/ilb.jpg');
  assert.deepEqual(
    body.albums.map((a) => [a.title, a.year, a.inLidarr]),
    [
      ['New Live One', 2024, false], // unmonitored: still requestable
      ['Old One', 2001, true],
    ],
  );
  assert.deepEqual(body.albums[0].secondaryTypes, ['Live']);
  assert.equal(body.albums[1].imageUrl, 'http://img/old.jpg');
  assert.ok(body.albums.every((a) => a.artistName === 'In Lidarr Band' && a.foreignArtistId === IN_LIDARR_ARTIST));
  assert.equal(up.calls.findLast((c) => c.path === '/api/v1/album').query.artistId, '7');
  assert.equal(up.calls.filter((c) => c.path === '/ws/2/release-group').length, mbBefore, 'no MusicBrainz call needed');
});

test('unknown artist is a 404', async () => {
  const res = await api(`/api/music/artist/${UNKNOWN}`);
  assert.equal(res.status, 404);
  assert.ok(res.body.error);
});

test('non-uuid artist id is a 400', async () => {
  for (const bad of ['radiohead', '123', 'lidarr:a74b1b7f-71a5-4011-9441-d0b5e4122711']) {
    const res = await api(`/api/music/artist/${encodeURIComponent(bad)}`);
    assert.equal(res.status, 400, bad);
  }
});

test('Lidarr lookup down: 503 "unavailable right now", not a crash', async () => {
  up.state.lidarrLookupDown = true;
  try {
    const res = await api(`/api/music/artist/${'44444444-4444-4444-8444-444444444444'}`);
    assert.equal(res.status, 503);
    assert.match(res.body.error, /unavailable right now/);
  } finally {
    up.state.lidarrLookupDown = false;
  }
});

test('read-only: nothing was added or changed in Lidarr', () => {
  const writes = up.calls.filter((c) => c.method !== 'GET');
  assert.deepEqual(writes, []);
});
