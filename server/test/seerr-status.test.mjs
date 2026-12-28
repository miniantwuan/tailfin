// Movie/TV request status tests: real Twuanflix server against the mock Seerr.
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

async function get(path) {
  const res = await fetch(base + path, { headers: KID });
  assert.equal(res.status, 200, path);
  return res.json();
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


// Movie/TV status mapping. Seerr's "processing" (3) only means "sent to Sonarr/Radarr";
// it is "downloading" only when Seerr's download tracker has a queue entry for it.
// Fixtures follow Seerr v3.5 Media.downloadStatus (DownloadingItem[]).
test('search maps every Seerr status honestly', async () => {
  const { video } = await get('/api/search?q=status%20check');
  const by = Object.fromEntries(video.map((v) => [v.tmdbId, v]));
  assert.equal(by[604].availability, 'downloading');
  assert.equal(by[604].progress, 0.75); // (size - sizeLeft) / size
  assert.equal(by[605].availability, 'searching'); // processing, nothing in the queue
  assert.equal(by[605].progress, undefined);
  assert.equal(by[606].availability, 'searching'); // only a delay-profile hold, not a download
  assert.equal(by[607].availability, 'requested'); // pending approval
  assert.equal(by[608].availability, 'none'); // blocklisted (6) and other codes
  assert.equal(by[609].availability, 'none'); // no mediaInfo at all
  assert.equal(by[1399].availability, 'downloading');
  assert.equal(by[1399].progress, 0.75); // season pack counted once, not per episode
  assert.equal(by[610].availability, 'notFound'); // processing 4 days, nothing ever queued
  assert.equal(by[611].availability, 'stuck'); // stalled torrent = queue status 'warning'
  assert.equal(by[611].progress, 0.25);
  assert.equal(by[612].availability, 'stuck'); // failed; the delay-held release doesn't count
  assert.equal(by[613].availability, 'downloading'); // a healthy download wins over a stalled one
  assert.equal(by[613].progress, 0.5); // progress from the healthy download only
});

test('not found yet only after 3 days with an empty queue', async () => {
  const { video } = await get('/api/search?q=status%20check');
  const by = Object.fromEntries(video.map((v) => [v.tmdbId, v.availability]));
  assert.equal(by[605], 'searching'); // processing for 1 day
  assert.equal(by[610], 'notFound'); // processing for 4 days
  assert.equal(by[606], 'searching'); // 10 days, but a release was found and is held by a delay profile
  assert.equal(by[604], 'downloading'); // 10 days, but downloading
  assert.equal(by[607], 'requested'); // 10 days awaiting approval is still just pending
});

test('movie details: downloading vs searching', async () => {
  const dl = await get('/api/video/movie/604');
  assert.equal(dl.availability, 'downloading');
  assert.equal(dl.progress, 0.75);
  assert.equal((await get('/api/video/movie/605')).availability, 'searching');
  assert.equal((await get('/api/video/movie/607')).availability, 'requested');
});

test('tv details: each season gets its own status, downloading only where the queue has its episodes', async () => {
  const show = await get('/api/video/tv/1399');
  assert.equal(show.availability, 'downloading');
  const s = Object.fromEntries(show.seasons.map((x) => [x.seasonNumber, x]));
  assert.equal(s[0], undefined); // specials dropped
  assert.equal(s[1].availability, 'available');
  assert.equal(s[2].availability, 'downloading');
  assert.equal(s[2].progress, 0.75);
  assert.equal(s[3].availability, 'searching'); // processing, but nothing queued for season 3
  assert.equal(s[3].progress, undefined);
  assert.equal(s[4].availability, 'requested');
  assert.equal(s[5].availability, 'none'); // not in mediaInfo.seasons
  assert.equal(s[6].availability, 'stuck'); // its only queue entry is stalled
  assert.equal(s[6].progress, 0.75);
  assert.equal(s[7].availability, 'notFound'); // season processing 5 days, nothing queued
});

test('my requests use the request media status and download info', async () => {
  const { requests } = await get('/api/requests/video');
  const by = Object.fromEntries(requests.map((r) => [r.tmdbId, r]));
  assert.equal(by[603].availability, 'requested');
  assert.equal(by[603].status, 'pending');
  assert.equal(by[604].availability, 'downloading');
  assert.equal(by[604].progress, 0.75);
  assert.equal(by[604].status, 'approved');
  assert.equal(by[605].availability, 'searching');
  assert.equal(by[606].availability, 'searching');
  assert.equal(by[608].availability, 'none');
  assert.equal(by[1399].availability, 'downloading');
  assert.equal(by[1399].title, 'Season Show');
  assert.equal(by[610].availability, 'notFound');
  assert.equal(by[611].availability, 'stuck');
  assert.equal(by[613].availability, 'downloading');
});

// Seerr only creates mediaInfo.seasons rows from a Sonarr or Jellyfin scan
// (lib/scanners/baseScanner.ts); right after a request the asked-for seasons live only in
// mediaInfo.requests[].seasons (SeasonRequest). Those must show as requested and not be selectable.
test('tv details: requested seasons count before Seerr has scanned them', async () => {
  const show = await get('/api/video/tv/1400');
  assert.equal(show.availability, 'downloading');
  const s = Object.fromEntries(show.seasons.map((x) => [x.seasonNumber, x.availability]));
  assert.equal(s[1], 'downloading'); // approved request, episodes in the queue
  assert.equal(s[2], 'searching'); // approved request, nothing queued yet
  assert.equal(s[3], 'searching');
  assert.equal(s[4], 'none'); // never requested: still selectable
});

test('tv details: pending request seasons are requested; declined and 4K requests are not', async () => {
  const show = await get('/api/video/tv/1401');
  assert.equal(show.availability, 'requested');
  const s = Object.fromEntries(show.seasons.map((x) => [x.seasonNumber, x.availability]));
  assert.equal(s[1], 'requested');
  assert.equal(s[2], 'requested');
  assert.equal(s[3], 'none'); // declined
  assert.equal(s[4], 'none'); // 4K request only; Twuanflix requests non-4K
});

test('tv details: media status still unknown but requests are open', async () => {
  const show = await get('/api/video/tv/1402');
  assert.equal(show.availability, 'searching'); // approved request wins
  const s = Object.fromEntries(show.seasons.map((x) => [x.seasonNumber, x.availability]));
  assert.equal(s[1], 'searching'); // season row says unknown, request says approved
  assert.equal(s[2], 'stuck'); // request failed to reach Sonarr; Seerr won't take a new one
  assert.equal(s[3], 'none');
  // Search results don't carry requests, so they show Seerr's media status as is.
  const { video } = await get('/api/search?q=status%20check');
  assert.equal(video.find((v) => v.tmdbId === 1402).availability, 'none');
  // My requests go by the request itself: approved on 2026-02-01 (mock createdAt), nothing queued since.
  const { requests } = await get('/api/requests/video');
  assert.equal(requests.find((r) => r.tmdbId === 1402).availability, 'notFound');
});

test('tv: queue items without episode info still count as downloading', async () => {
  const show = await get('/api/video/tv/1403');
  assert.equal(show.availability, 'downloading');
  const s = Object.fromEntries(show.seasons.map((x) => [x.seasonNumber, x.availability]));
  assert.equal(s[1], 'downloading');
  assert.equal(s[2], 'downloading'); // can't tell which season, so every in-progress one
  assert.equal(s[3], 'available');
});

// Seerr's Media entity carries jellyfinMediaId (server/entity/Media.ts), set by its Jellyfin scanner
// from the item Id. Passed on as jellyfinId only for available/partial titles with a real Jellyfin id.
test('jellyfinId passes through for titles in Jellyfin, and only then', async () => {
  const { video } = await get('/api/search?q=status%20check');
  const by = Object.fromEntries(video.map((v) => [v.tmdbId, v]));
  assert.equal(by[614].availability, 'available');
  assert.equal(by[614].jellyfinId, 'a1b2c3d4e5f60718293a4b5c6d7e8f90'); // normalized; never the 4K id
  assert.equal(by[1404].availability, 'partial');
  assert.equal(by[1404].jellyfinId, '9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a');
  for (const id of [604, 605, 609, 615, 616, 617, 1399]) assert.equal('jellyfinId' in by[id], false, `search ${id}`);

  const movie = await get('/api/video/movie/614');
  assert.equal(movie.jellyfinId, 'a1b2c3d4e5f60718293a4b5c6d7e8f90');
  const show = await get('/api/video/tv/1404');
  assert.equal(show.jellyfinId, '9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a');
  assert.deepEqual(show.seasons.map((s) => s.availability), ['available', 'none']);
  for (const id of [615, 616, 617]) assert.equal('jellyfinId' in (await get(`/api/video/movie/${id}`)), false, `details ${id}`);
  assert.equal('jellyfinId' in (await get('/api/video/tv/1399')), false);

  const { requests } = await get('/api/requests/video');
  const req = Object.fromEntries(requests.map((r) => [r.tmdbId, r]));
  assert.equal(req[614].jellyfinId, 'a1b2c3d4e5f60718293a4b5c6d7e8f90');
  assert.equal(req[1404].jellyfinId, '9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a');
  for (const id of [603, 604, 615, 616, 617]) assert.equal('jellyfinId' in req[id], false, `request ${id}`);
});
