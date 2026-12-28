// Music request statuses after approval: searching (nothing grabbed; notFound after 3 days) →
// downloading (healthy entry in Lidarr's queue) or stuck (failed/stalled/blocked entry) → partial →
// available (track files). Uses the Lidarr simulator's download queue (mock-upstreams.mjs).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { startMockUpstreams } from './mock-upstreams.mjs';
import { freePort } from './free-port.mjs';

const RADIOHEAD = 'a74b1b7f-71a5-4011-9441-d0b5e4122711';
const OK_COMPUTER = '0b6b4ba0-d36f-47bd-b4ea-6a5b91842d29';
const MOON = '33333333-3333-4333-8333-000000000001';
const NEW_LIVE_ONE = '22222222-2222-4222-8222-000000000002';
const ADMIN = { Authorization: 'Bearer admintok' };

const stacks = [];
after(() => stacks.forEach((s) => (s.server.kill(), s.up.close())));

/** A port the OS says is free (random ranges collide once a file starts many stacks). */
async function startStack(state = {}) {
  const up = await startMockUpstreams();
  Object.assign(up.state, state);
  const url = `http://127.0.0.1:${up.port}`;
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = mkdtempSync(join(tmpdir(), 'twuanflix-test-'));
  const server = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    env: {
      ...process.env,
      PORT: String(port),
      JELLYFIN_URL: url,
      LIDARR_URL: url,
      LIDARR_API_KEY: 'lidarr-key',
      MUSICBRAINZ_URL: url,
      DATA_DIR: dataDir,
      LOG_LEVEL: 'silent',
    },
    stdio: 'inherit',
  });
  const stack = { up, server, base, dataDir, lidarr: up.state.lidarr };
  stacks.push(stack);
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(base + '/api/health')).ok) return stack;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Twuanflix server did not start');
}

async function request(s, kind, foreignId, title) {
  const res = await fetch(s.base + '/api/requests/music', {
    method: 'POST',
    headers: { ...ADMIN, 'content-type': 'application/json' },
    body: JSON.stringify({ kind, foreignId, title }),
  });
  const body = await res.json();
  assert.equal(res.status, 201, JSON.stringify(body));
  assert.equal(body.request.status, 'searching', 'approved requests start as searching');
}

/** GET the Requests list; returns { status by foreignId, Lidarr calls the refresh made }. */
async function list(s) {
  const before = s.up.calls.length;
  const res = await fetch(s.base + '/api/requests/music', { headers: ADMIN });
  assert.equal(res.status, 200);
  const { requests } = await res.json();
  const calls = s.up.calls.slice(before).filter((c) => c.path.startsWith('/api/v1/'));
  return { status: Object.fromEntries(requests.map((r) => [r.foreignId, r.status])), calls };
}

const album = (s, mbid) => s.lidarr.albums.find((a) => a.foreignAlbumId === mbid);
const setFiles = (s, mbid, n) => (album(s, mbid).statistics.trackFileCount = n);
const queueCalls = (calls) => calls.filter((c) => c.path === '/api/v1/queue/details');

test('album: searching while nothing is queued (Lidarr found nothing)', async () => {
  const s = await startStack({ lidarrNoDownloads: true });
  await request(s, 'album', OK_COMPUTER, 'OK Computer');
  const { status, calls } = await list(s);
  assert.equal(status[OK_COMPUTER], 'searching');
  assert.equal(queueCalls(calls).length, 1);
  assert.deepEqual(queueCalls(calls)[0].query, { includeArtist: 'false', includeAlbum: 'false' });
});

test('album: downloading when queued, then partial and available from track files', async () => {
  const s = await startStack({ lidarrQueueOnSearch: true });
  await request(s, 'album', OK_COMPUTER, 'OK Computer');
  assert.equal(s.lidarr.queue.length, 1);
  assert.equal((await list(s)).status[OK_COMPUTER], 'downloading');
  assert.equal((await list(s)).status[OK_COMPUTER], 'downloading', 'downloading keeps refreshing');

  setFiles(s, OK_COMPUTER, 5); // some tracks imported; still in the queue
  assert.equal((await list(s)).status[OK_COMPUTER], 'partial', 'files win over the queue');

  setFiles(s, OK_COMPUTER, 12);
  s.lidarr.queue.length = 0;
  assert.equal((await list(s)).status[OK_COMPUTER], 'available');
  const { calls } = await list(s);
  assert.equal(calls.length, 0, 'available rows are no longer refreshed');
});

test('album: failed, blocked or ignored queue entries are "stuck", not "downloading"', async () => {
  for (const extra of [
    { status: 'failed', trackedDownloadStatus: 'error', trackedDownloadState: 'downloadFailed' },
    { status: 'completed', trackedDownloadStatus: 'warning', trackedDownloadState: 'importBlocked' },
    { status: 'completed', trackedDownloadStatus: 'error', trackedDownloadState: 'importFailed' },
    { status: 'completed', trackedDownloadStatus: 'ok', trackedDownloadState: 'ignored' },
    { status: 'downloading', trackedDownloadStatus: 'ok', trackedDownloadState: 'downloadFailedPending' },
  ]) {
    const s = await startStack({ lidarrNoDownloads: true });
    await request(s, 'album', OK_COMPUTER, 'OK Computer');
    s.lidarr.queue.push(s.lidarr.queueRecord(album(s, OK_COMPUTER), extra));
    assert.equal((await list(s)).status[OK_COMPUTER], 'stuck', JSON.stringify(extra));
  }
});

test('album: a stalled download (client warning) is "stuck", and recovers to "downloading"', async () => {
  const s = await startStack({ lidarrQueueOnSearch: true });
  await request(s, 'album', OK_COMPUTER, 'OK Computer');
  const entry = s.lidarr.queue[0];
  // qBittorrent stalledDL → DownloadItemStatus.Warning (Download/Clients/QBittorrent/QBittorrent.cs).
  Object.assign(entry, { status: 'warning', errorMessage: 'The download is stalled with no connections', timeleft: null });
  assert.equal((await list(s)).status[OK_COMPUTER], 'stuck');
  assert.equal((await list(s)).status[OK_COMPUTER], 'stuck', 'stuck keeps refreshing');

  Object.assign(entry, { status: 'downloading', errorMessage: null });
  assert.equal((await list(s)).status[OK_COMPUTER], 'downloading');

  // Lidarr's own warning (e.g. "Unable to parse albums from title") also counts as stuck.
  Object.assign(entry, { trackedDownloadStatus: 'warning', statusMessages: [{ title: 'x', messages: ['Unable to parse albums from title'] }] });
  assert.equal((await list(s)).status[OK_COMPUTER], 'stuck');
});

test('precedence: a healthy entry beats a stuck one; files beat both', async () => {
  const s = await startStack({ lidarrQueueOnSearch: true });
  await request(s, 'album', OK_COMPUTER, 'OK Computer');
  const a = album(s, OK_COMPUTER);
  s.lidarr.queue.push(s.lidarr.queueRecord(a, { status: 'warning' })); // an older stalled grab
  assert.equal((await list(s)).status[OK_COMPUTER], 'downloading');
  s.lidarr.queue.splice(0, 1); // the healthy one goes away
  assert.equal((await list(s)).status[OK_COMPUTER], 'stuck');
  setFiles(s, OK_COMPUTER, 3);
  assert.equal((await list(s)).status[OK_COMPUTER], 'partial');
});

test('album: a pending release held by a delay profile is "downloading"', async () => {
  const s = await startStack({ lidarrNoDownloads: true });
  await request(s, 'album', OK_COMPUTER, 'OK Computer');
  s.lidarr.queue.push(s.lidarr.queueRecord(album(s, OK_COMPUTER), { status: 'delay', trackedDownloadStatus: undefined, trackedDownloadState: undefined, downloadClient: undefined }));
  assert.equal((await list(s)).status[OK_COMPUTER], 'downloading');
});

test('artist: downloading when any of their albums is queued, partial and available from files', async () => {
  const s = await startStack({ lidarrQueueOnSearch: true });
  await request(s, 'artist', RADIOHEAD, 'Radiohead');
  assert.equal(s.lidarr.queue.length, 2, 'both monitored albums grabbed');
  s.lidarr.queue.splice(0, 1); // only one still downloading
  assert.equal((await list(s)).status[RADIOHEAD], 'downloading');

  setFiles(s, OK_COMPUTER, 12);
  assert.equal((await list(s)).status[RADIOHEAD], 'partial', 'one of two albums done');
  setFiles(s, MOON, 12);
  assert.equal((await list(s)).status[RADIOHEAD], 'available');
});

test('artist: stuck when their only queued album is stalled; downloading if another is healthy', async () => {
  const s = await startStack({ lidarrQueueOnSearch: true });
  await request(s, 'artist', RADIOHEAD, 'Radiohead');
  const [first, second] = s.lidarr.queue;
  first.status = 'warning';
  assert.equal((await list(s)).status[RADIOHEAD], 'downloading', 'one album still downloading');
  second.trackedDownloadState = 'importBlocked';
  assert.equal((await list(s)).status[RADIOHEAD], 'stuck');
});

test('artist: searching when none of their albums is queued', async () => {
  const s = await startStack({ lidarrNoDownloads: true });
  await request(s, 'artist', RADIOHEAD, 'Radiohead');
  assert.equal((await list(s)).status[RADIOHEAD], 'searching');
});

test('several active rows: the queue is fetched once per refresh', async () => {
  const s = await startStack({ lidarrQueueOnSearch: true });
  await request(s, 'album', OK_COMPUTER, 'OK Computer');
  await request(s, 'album', NEW_LIVE_ONE, 'New Live One');
  await request(s, 'artist', RADIOHEAD, 'Radiohead'); // already in Lidarr now, so this monitors the rest
  const { status, calls } = await list(s);
  assert.deepEqual(status, { [OK_COMPUTER]: 'downloading', [NEW_LIVE_ONE]: 'downloading', [RADIOHEAD]: 'downloading' });
  assert.equal(queueCalls(calls).length, 1);
  assert.equal(calls.length, 4, 'one queue fetch + one lookup per active row');
});

test('queue unreachable: the list still loads, using file counts', async () => {
  const s = await startStack({ lidarrQueueOnSearch: true });
  await request(s, 'album', OK_COMPUTER, 'OK Computer');
  await request(s, 'album', NEW_LIVE_ONE, 'New Live One');
  assert.equal((await list(s)).status[OK_COMPUTER], 'downloading');

  s.up.state.lidarrQueueDown = true;
  setFiles(s, NEW_LIVE_ONE, 12);
  const { status } = await list(s);
  assert.equal(status[OK_COMPUTER], 'downloading', 'last known download kept, not downgraded');
  assert.equal(status[NEW_LIVE_ONE], 'available', 'file counts still apply');
});

test('queue unreachable from the start: no files means searching', async () => {
  const s = await startStack({ lidarrQueueOnSearch: true, lidarrQueueDown: true });
  await request(s, 'album', OK_COMPUTER, 'OK Computer');
  assert.equal((await list(s)).status[OK_COMPUTER], 'searching');
});

// ---- notFound: approved, nothing grabbed and no files for NOT_FOUND_AFTER_MS (3 days) ----
const age = (s, days) => {
  const db = new DatabaseSync(join(s.dataDir, 'twuanflix.db'));
  db.prepare(`UPDATE music_requests SET updated_at = datetime('now', ?)`).run(`-${days} days`);
  db.close();
};
const updatedAt = (s) => {
  const db = new DatabaseSync(join(s.dataDir, 'twuanflix.db'));
  const { updated_at } = db.prepare('SELECT updated_at FROM music_requests').get();
  db.close();
  return updated_at;
};

test('notFound: searching for over 3 days with nothing queued; stays notFound and keeps refreshing', async () => {
  const s = await startStack({ lidarrNoDownloads: true });
  await request(s, 'album', OK_COMPUTER, 'OK Computer');
  age(s, 2.9);
  assert.equal((await list(s)).status[OK_COMPUTER], 'searching', 'under 3 days');
  age(s, 3.1);
  assert.equal((await list(s)).status[OK_COMPUTER], 'notFound');
  const since = updatedAt(s);
  const { status, calls } = await list(s);
  assert.equal(status[OK_COMPUTER], 'notFound');
  assert.equal(queueCalls(calls).length, 1, 'still refreshed');
  assert.equal(updatedAt(s), since, 'no status write while nothing changes');
});

test('notFound → downloading → available when Lidarr finds it later', async () => {
  const s = await startStack({ lidarrNoDownloads: true });
  await request(s, 'album', OK_COMPUTER, 'OK Computer');
  age(s, 4);
  assert.equal((await list(s)).status[OK_COMPUTER], 'notFound');
  s.lidarr.queue.push(s.lidarr.queueRecord(album(s, OK_COMPUTER)));
  assert.equal((await list(s)).status[OK_COMPUTER], 'downloading');
  s.lidarr.queue.length = 0;
  setFiles(s, OK_COMPUTER, 12);
  assert.equal((await list(s)).status[OK_COMPUTER], 'available');
});

test('notFound → partial straight from files; stuck is never turned into notFound', async () => {
  const s = await startStack({ lidarrNoDownloads: true });
  await request(s, 'album', OK_COMPUTER, 'OK Computer');
  age(s, 4);
  assert.equal((await list(s)).status[OK_COMPUTER], 'notFound');
  setFiles(s, OK_COMPUTER, 4);
  assert.equal((await list(s)).status[OK_COMPUTER], 'partial');

  const t = await startStack({ lidarrNoDownloads: true });
  await request(t, 'album', OK_COMPUTER, 'OK Computer');
  t.lidarr.queue.push(t.lidarr.queueRecord(album(t, OK_COMPUTER), { status: 'failed' }));
  assert.equal((await list(t)).status[OK_COMPUTER], 'stuck');
  age(t, 10);
  assert.equal((await list(t)).status[OK_COMPUTER], 'stuck');
});

test('a download that drops out of the queue restarts the 3-day clock', async () => {
  const s = await startStack({ lidarrQueueOnSearch: true });
  await request(s, 'album', OK_COMPUTER, 'OK Computer');
  age(s, 5);
  assert.equal((await list(s)).status[OK_COMPUTER], 'downloading');
  s.lidarr.queue.length = 0; // e.g. failed download removed; Lidarr searches again
  assert.equal((await list(s)).status[OK_COMPUTER], 'searching', 'status change bumps updated_at');
});

test('queue unreachable: an old searching row is not marked notFound (we can\'t see the queue)', async () => {
  const s = await startStack({ lidarrNoDownloads: true, lidarrQueueDown: true });
  await request(s, 'album', OK_COMPUTER, 'OK Computer');
  age(s, 4);
  assert.equal((await list(s)).status[OK_COMPUTER], 'searching');
});
