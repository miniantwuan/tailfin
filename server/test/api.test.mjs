// End-to-end API tests: real Twuanflix server against mock upstreams.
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
const ADMIN = { Authorization: 'Bearer admintok' };

async function api(path, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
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
      JELLYFIN_VIDEO_URL: 'https://watch.example.test',
      JELLYFIN_CAST_URL: 'http://192.168.1.10:8096/',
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

test('rejects requests without a Jellyfin token', async () => {
  assert.equal((await api('/api/me')).status, 401);
  assert.equal((await api('/api/me', { headers: { Authorization: 'Bearer nope' } })).status, 401);
});

test('percent-encoded paths cannot dodge the sign-in check', async () => {
  for (const path of ['/%61pi/me', '/%61pi/requests/music', '/api/%6De', '/%61%70%69/search?q=x']) {
    assert.equal((await api(path)).status, 401, path);
  }
  const report = await fetch(base + '/%61pi/reports', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'x', deviceId: 'd' }) });
  assert.equal(report.status, 401);
  assert.equal((await api('/api/health')).status, 200);
});

test('identifies users and admins from their Jellyfin token', async () => {
  const kid = await api('/api/me', { headers: KID });
  assert.equal(kid.body.isAdmin, false);
  assert.equal(kid.body.id, 'bbbb2222');
  assert.equal((await api('/api/me', { headers: ADMIN })).body.isAdmin, true);
  // The separate video address (if the owner set one) reaches every signed-in user.
  assert.equal(kid.body.videoUrl, 'https://watch.example.test');
  // So does the address TVs use when something is cast (trailing slash trimmed).
  assert.equal(kid.body.castUrl, 'http://192.168.1.10:8096');
});

test('search merges library, video and music, and drops people', async () => {
  const { body } = await api("/api/search?q=it's", { headers: KID });
  assert.equal(body.library.length, 1);
  assert.deepEqual(body.video.map((v) => v.mediaType), ['movie']);
  assert.equal(body.video[0].availability, 'available');
  // Seerr's mediaInfo.jellyfinMediaId, so the app can open the title in Jellyfin.
  assert.equal(body.video[0].jellyfinId, 'f1e2d3c4b5a697881f2e3d4c5b6a7980');
  assert.equal(body.music.length, 2);
  // Seerr needs apostrophes percent-encoded.
  const seerrCall = up.calls.find((c) => c.path === '/api/v1/search');
  assert.equal(seerrCall.query.query, "it's");
});

test('video requests go to Jellyseerr as the requesting user', async () => {
  const res = await api('/api/requests/video', { method: 'POST', headers: KID, body: { mediaType: 'movie', tmdbId: 603 } });
  assert.equal(res.status, 201);
  const call = up.calls.findLast((c) => c.path === '/api/v1/request' && c.method === 'POST');
  assert.equal(call.headers['x-api-user'], '7');
  assert.equal(call.headers['x-api-key'], 'seerr-key');
  assert.deepEqual(call.body, { mediaType: 'movie', mediaId: 603 });
});

test('music requests: user requests, admin approves, Lidarr gets it, status reaches available', async () => {
  const created = await api('/api/requests/music', {
    method: 'POST',
    headers: KID,
    body: { kind: 'album', foreignId: up.ids.OK_COMPUTER, title: 'OK Computer', artistName: 'Radiohead' },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.request.status, 'pending');
  const id = created.body.request.id;

  const dup = await api('/api/requests/music', {
    method: 'POST',
    headers: KID,
    body: { kind: 'album', foreignId: up.ids.OK_COMPUTER, title: 'OK Computer', artistName: 'Radiohead' },
  });
  assert.equal(dup.body.duplicate, true);

  assert.equal((await api(`/api/requests/music/${id}/approve`, { method: 'POST', headers: KID })).status, 403);

  const approved = await api(`/api/requests/music/${id}/approve`, { method: 'POST', headers: ADMIN });
  assert.equal(approved.body.request.status, 'searching');
  const add = up.calls.find((c) => c.path === '/api/v1/album' && c.method === 'POST');
  assert.equal(add.body.monitored, true);
  assert.equal(add.body.artist.rootFolderPath, '/music');
  assert.equal(add.body.addOptions.searchForNewAlbum, true);

  const mine = await api('/api/requests/music', { headers: KID });
  assert.equal(mine.body.requests[0].status, 'available');
});

test('invalid bodies are rejected with 400', async () => {
  assert.equal((await api('/api/requests/music', { method: 'POST', headers: KID, body: { kind: 'song' } })).status, 400);
  assert.equal((await api('/api/requests/video', { method: 'POST', headers: KID, body: { mediaType: 'movie' } })).status, 400);
});

test('Next up: each person can hide a show, per episode, and undo it', async () => {
  const series = 'aaaabbbbccccddddeeeeffff00001111';
  const ep = '1111222233334444555566667777aaaa';
  assert.deepEqual((await api('/api/next-up/hidden', { headers: KID })).body, { hidden: [] });
  assert.equal((await api('/api/next-up/hidden', { method: 'POST', headers: KID, body: { seriesId: series, episodeId: ep } })).status, 200);
  const mine = (await api('/api/next-up/hidden', { headers: KID })).body.hidden;
  assert.equal(mine.length, 1);
  assert.equal(mine[0].seriesId, series);
  assert.equal(mine[0].episodeId, ep);
  // Someone else's list is separate.
  assert.equal((await api('/api/next-up/hidden', { headers: ADMIN })).body.hidden.length, 0);
  // Dashed ids are accepted and stored the same way; bad ids are refused.
  assert.equal((await api('/api/next-up/hidden', { method: 'POST', headers: KID, body: { seriesId: 'nope', episodeId: ep } })).status, 400);
  assert.equal((await api(`/api/next-up/hidden/${series}`, { method: 'DELETE', headers: KID })).status, 200);
  assert.equal((await api('/api/next-up/hidden', { headers: KID })).body.hidden.length, 0);
  assert.equal((await api('/api/next-up/hidden')).status, 401);
});
