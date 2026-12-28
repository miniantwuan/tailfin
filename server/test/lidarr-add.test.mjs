// Sending approved music requests to Lidarr: the requested album must end up monitored (with its
// artist) and searched, after Lidarr's own post-add refresh/scan has run. The Lidarr simulator in
// mock-upstreams.mjs models that post-add behaviour from Lidarr's source.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { startMockUpstreams } from './mock-upstreams.mjs';
import { freePort } from './free-port.mjs';

const RADIOHEAD = 'a74b1b7f-71a5-4011-9441-d0b5e4122711';
const OK_COMPUTER = '0b6b4ba0-d36f-47bd-b4ea-6a5b91842d29';
const MOON = '33333333-3333-4333-8333-000000000001';
const IN_LIDARR_ARTIST = '11111111-1111-4111-8111-111111111111';
const NEW_LIVE_ONE = '22222222-2222-4222-8222-000000000002';
const FILTERED_SINGLE = '22222222-2222-4222-8222-000000000003';
const ADMIN = { Authorization: 'Bearer admintok' };

const stacks = [];
after(() => stacks.forEach((s) => (s.server.kill(), s.up.close())));

async function startStack() {
  const up = await startMockUpstreams();
  const url = `http://127.0.0.1:${up.port}`;
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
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
  const stack = { up, server, base, lidarr: up.state.lidarr };
  stacks.push(stack);
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(base + '/api/health')).ok) return stack;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Twuanflix server did not start');
}

async function request(stack, kind, foreignId, title) {
  const res = await fetch(stack.base + '/api/requests/music', {
    method: 'POST',
    headers: { ...ADMIN, 'content-type': 'application/json' },
    body: JSON.stringify({ kind, foreignId, title }),
  });
  const body = await res.json();
  assert.equal(res.status, 201, JSON.stringify(body));
  assert.equal(body.request.status, 'searching', body.request.error);
  return body.request;
}

const album = (s, mbid) => s.lidarr.albums.find((a) => a.foreignAlbumId === mbid);
const artist = (s, mbid) => s.lidarr.artists.find((a) => a.foreignArtistId === mbid);
const searched = (s) => s.lidarr.commands.flatMap((c) => c.searchedAlbumIds);
const writes = (s) => s.up.calls.filter((c) => c.method !== 'GET' && c.path.startsWith('/api/v1/')).map((c) => `${c.method} ${c.path.slice(7)}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let s; // shared stack for the one-album tests, which run in order

test('one album, new artist: album and artist monitored after Lidarr\'s post-add scan, only that album searched', async () => {
  s = await startStack();
  s.up.state.lidarrScanDelayMs = 150; // Lidarr refreshes and scans after POST /album returns
  s.up.state.lidarrNoDownloads = true;
  await request(s, 'album', OK_COMPUTER, 'OK Computer');

  assert.deepEqual(writes(s), ['POST /album'], 'one write; Lidarr does the rest itself');
  const post = s.up.calls.find((c) => c.method === 'POST' && c.path === '/api/v1/album').body;
  assert.equal(post.monitored, true);
  assert.equal(post.artist.monitored, true);
  assert.equal(post.artist.monitorNewItems, 'none');
  assert.deepEqual(post.artist.addOptions, { monitor: 'unknown', albumsToMonitor: [OK_COMPUTER], searchForMissingAlbums: true });

  await sleep(300); // the scan has run now
  const radiohead = artist(s, RADIOHEAD);
  assert.equal(radiohead.monitored, true, 'artist monitored');
  assert.equal(radiohead.monitorNewItems, 'none', 'new releases not auto-monitored');
  assert.equal(radiohead.addOptions, null, 'post-add actions done');
  assert.equal(album(s, OK_COMPUTER).monitored, true, 'requested album monitored');
  assert.equal(album(s, MOON).monitored, false, 'rest of the discography unmonitored');
  assert.deepEqual(searched(s), [album(s, OK_COMPUTER).id], 'searched once, for just this album');

  // A later scan (scheduled refresh, import) doesn't undo monitoring or search again.
  s.lidarr.scan(radiohead.id);
  assert.equal(album(s, OK_COMPUTER).monitored, true);
  assert.deepEqual(searched(s), [album(s, OK_COMPUTER).id]);
});

test('the old request body really did leave the album and artist unmonitored (regression guard for the mock)', async () => {
  // Sends what addAlbum used to send straight to the simulator: monitor "none" unmonitors everything.
  const t = await startStack();
  const res = await fetch(`http://127.0.0.1:${t.up.port}/api/v1/album`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      foreignAlbumId: OK_COMPUTER, monitored: true, addOptions: { searchForNewAlbum: true },
      artist: { artistName: 'Radiohead', foreignArtistId: RADIOHEAD, rootFolderPath: '/music', qualityProfileId: 1, metadataProfileId: 1, monitored: true, monitorNewItems: 'none', addOptions: { monitor: 'none', searchForMissingAlbums: false } },
    }),
  });
  assert.equal(res.status, 201);
  assert.equal(artist(t, RADIOHEAD).monitored, false);
  assert.equal(album(t, OK_COMPUTER).monitored, false);
});

test('one album, existing artist, album already in Lidarr but unmonitored: monitored, artist re-monitored, searched', async () => {
  const band = artist(s, IN_LIDARR_ARTIST);
  band.monitored = false; // e.g. an artist hit by the old bug
  const before = writes(s).length;
  await request(s, 'album', NEW_LIVE_ONE, 'New Live One');

  assert.deepEqual(writes(s).slice(before), ['PUT /artist/editor', 'PUT /album/monitor', 'POST /command']);
  assert.deepEqual(s.up.calls.find((c) => c.path === '/api/v1/artist/editor').body, { artistIds: [7], monitored: true });
  assert.equal(band.monitored, true);
  assert.equal(band.monitorNewItems, 'all', 'artist settings otherwise untouched');
  assert.equal(album(s, NEW_LIVE_ONE).monitored, true);
  assert.equal(s.lidarr.commands.at(-1).name, 'AlbumSearch');
  assert.deepEqual(s.lidarr.commands.at(-1).searchedAlbumIds, [album(s, NEW_LIVE_ONE).id]);
});

test('one album, existing artist, album not in Lidarr (metadata profile skipped it): added monitored and searched', async () => {
  const before = writes(s).length;
  const searchesBefore = searched(s).length;
  await request(s, 'album', FILTERED_SINGLE, 'Filtered Single');
  await sleep(300);

  assert.deepEqual(writes(s).slice(before), ['POST /album'], 'artist already monitored: no editor call');
  const post = s.up.calls.findLast((c) => c.method === 'POST' && c.path === '/api/v1/album').body;
  assert.equal(post.artist.id, 7, 'existing artist embedded as-is');
  assert.equal(post.artist.addOptions, null);
  assert.equal(album(s, FILTERED_SINGLE).monitored, true);
  assert.equal(album(s, FILTERED_SINGLE).addOptions.addType, 'manual', 'kept by later refreshes');
  assert.deepEqual(searched(s).slice(searchesBefore), [album(s, FILTERED_SINGLE).id]);
  assert.equal(album(s, '22222222-2222-4222-8222-000000000001').monitored, true, 'other albums untouched');
});

test('every album, artist already in Lidarr for one album: all albums and new releases monitored, missing ones searched', async () => {
  // Radiohead was added above with only OK Computer monitored.
  const radiohead = artist(s, RADIOHEAD);
  const before = writes(s).length;
  const searchesBefore = searched(s).length;
  await request(s, 'artist', RADIOHEAD, 'Radiohead');

  assert.deepEqual(writes(s).slice(before), ['PUT /artist/editor', 'PUT /album/monitor', 'POST /command']);
  assert.equal(radiohead.monitored, true);
  assert.equal(radiohead.monitorNewItems, 'all');
  assert.ok(s.lidarr.albums.filter((a) => a.artistId === radiohead.id).every((a) => a.monitored));
  assert.deepEqual(s.lidarr.commands.at(-1), { name: 'MissingAlbumSearch', artistId: radiohead.id, queuedBy: 'api', searchedAlbumIds: [album(s, OK_COMPUTER).id, album(s, MOON).id] });
  assert.equal(searched(s).length, searchesBefore + 2);
});

test('every album, new artist: POST /artist with everything monitored and a missing-album search', async () => {
  const t = await startStack();
  await request(t, 'artist', RADIOHEAD, 'Radiohead');

  assert.deepEqual(writes(t), ['POST /artist']);
  const post = t.up.calls.find((c) => c.method === 'POST' && c.path === '/api/v1/artist').body;
  assert.deepEqual(post.addOptions, { monitor: 'all', searchForMissingAlbums: true });
  assert.equal(post.monitorNewItems, 'all');
  const radiohead = artist(t, RADIOHEAD);
  assert.equal(radiohead.monitored, true);
  assert.ok(t.lidarr.albums.filter((a) => a.artistId === radiohead.id).every((a) => a.monitored));
  assert.equal(t.lidarr.commands.length, 1);
  assert.equal(t.lidarr.commands[0].name, 'MissingAlbumSearch');
  assert.equal(t.lidarr.commands[0].searchedAlbumIds.length, 2);
});
