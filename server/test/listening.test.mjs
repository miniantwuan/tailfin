// Resume listening: the saved listening spot, end to end against the real Twuanflix server and the
// mock Jellyfin (only sign-in is used: the spot is stored here, not in Jellyfin).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { startMockUpstreams } from './mock-upstreams.mjs';
import { freePort } from './free-port.mjs';

const KID = 'kidtok';
const ADMIN = 'admintok';
let up, proc, base, dataDir;

async function start() {
  proc = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    env: { ...process.env, PORT: base.split(':').pop(), JELLYFIN_URL: `http://127.0.0.1:${up.port}`, DATA_DIR: dataDir, LOG_LEVEL: 'silent' },
    stdio: 'inherit',
  });
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(base + '/api/health')).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Twuanflix server did not start');
}

async function api(method, path, token, body) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

const song = (n) => n.toString(16).padStart(32, '0');
const PHONE = { deviceId: 'phone-device-0001', deviceName: 'iPhone' };
const TABLET = { deviceId: 'tablet-device-0002', deviceName: 'Android' };
const spot = (over = {}) => ({
  ...PHONE,
  queueId: 'queue-aaaaaaaa',
  queue: [{ id: song(1) }, { id: song(2), queued: true }, { id: song(3), why: 'Similar to Radiohead' }],
  order: [0, 2, 1],
  index: 1,
  position: 42.5,
  source: 'DJ',
  shuffle: true,
  repeat: 'all',
  djAfter: song(99),
  ...over,
});

before(async () => {
  up = await startMockUpstreams();
  base = `http://127.0.0.1:${await freePort()}`;
  dataDir = mkdtempSync(join(tmpdir(), 'twuanflix-listening-test-'));
  await start();
});

after(() => {
  proc?.kill();
  up?.close();
});

test('needs a sign-in', async () => {
  assert.equal((await api('GET', '/api/listening')).status, 401);
  assert.equal((await api('PUT', '/api/listening', undefined, spot())).status, 401);
  assert.equal((await api('PUT', '/api/listening/position', 'nope', { ...PHONE, queueId: 'queue-aaaaaaaa', index: 0, position: 1 })).status, 401);
});

test('nothing saved yet reads as null', async () => {
  assert.deepEqual((await api('GET', '/api/listening', KID)).body, { state: null });
});

test('a saved spot comes back whole, and brief leaves the queue out', async () => {
  const put = await api('PUT', '/api/listening', KID, spot());
  assert.equal(put.status, 200);
  assert.ok(put.body.savedAt > 1_700_000_000_000);
  const { state } = (await api('GET', '/api/listening', KID)).body;
  assert.deepEqual(state, {
    queueId: 'queue-aaaaaaaa',
    deviceId: PHONE.deviceId,
    deviceName: 'iPhone',
    savedAt: put.body.savedAt,
    index: 1,
    position: 42.5,
    source: 'DJ',
    shuffle: true,
    repeat: 'all',
    djAfter: song(99),
    length: 3,
    queue: spot().queue,
    order: [0, 2, 1],
  });
  const brief = (await api('GET', '/api/listening?brief=1', KID)).body.state;
  assert.equal(brief.queue, undefined);
  assert.equal(brief.order, undefined);
  assert.equal(brief.length, 3);
  assert.equal(brief.savedAt, put.body.savedAt);
});

test("one person's spot is never another's", async () => {
  assert.deepEqual((await api('GET', '/api/listening', ADMIN)).body, { state: null });
  await api('PUT', '/api/listening', ADMIN, spot({ queueId: 'queue-admin000', queue: [{ id: song(7) }], order: undefined, index: 0, source: null }));
  assert.equal((await api('GET', '/api/listening', KID)).body.state.queueId, 'queue-aaaaaaaa');
  assert.equal((await api('GET', '/api/listening', ADMIN)).body.state.queue.length, 1);
});

test('a position save moves the song and moment, from any of the person\'s devices, and savedAt goes up', async () => {
  const before = (await api('GET', '/api/listening?brief=1', KID)).body.state.savedAt;
  const r = await api('PUT', '/api/listening/position', KID, { ...TABLET, queueId: 'queue-aaaaaaaa', index: 2, position: 7 });
  assert.equal(r.status, 200);
  assert.ok(r.body.savedAt > before);
  const { state } = (await api('GET', '/api/listening', KID)).body;
  assert.equal(state.index, 2);
  assert.equal(state.position, 7);
  assert.equal(state.deviceId, TABLET.deviceId);
  assert.equal(state.deviceName, 'Android');
  assert.equal(state.queue.length, 3);
});

test('a position save for a queue that is no longer the saved one is refused (409), and changes nothing', async () => {
  const r = await api('PUT', '/api/listening/position', KID, { ...PHONE, queueId: 'queue-older000', index: 0, position: 1 });
  assert.equal(r.status, 409);
  const { state } = (await api('GET', '/api/listening?brief=1', KID)).body;
  assert.equal(state.index, 2);
  assert.equal(state.deviceId, TABLET.deviceId);
});

test('a position past the end of the saved queue is refused', async () => {
  assert.equal((await api('PUT', '/api/listening/position', KID, { ...PHONE, queueId: 'queue-aaaaaaaa', index: 3, position: 0 })).status, 400);
});

test('the newest whole save wins and replaces the queue', async () => {
  const r = await api('PUT', '/api/listening', KID, spot({ queueId: 'queue-bbbbbbbb', queue: [{ id: song(5) }, { id: song(6) }], order: undefined, index: 0, position: 0, source: 'Favorites', shuffle: false, repeat: 'none', djAfter: undefined }));
  assert.equal(r.status, 200);
  const { state } = (await api('GET', '/api/listening', KID)).body;
  assert.equal(state.queueId, 'queue-bbbbbbbb');
  assert.deepEqual(state.queue, [{ id: song(5) }, { id: song(6) }]);
  assert.equal(state.order, undefined);
  assert.equal(state.djAfter, undefined);
  assert.equal(state.source, 'Favorites');
});

test('ids are stored without dashes, lowercase', async () => {
  await api('PUT', '/api/listening', KID, spot({ queueId: 'queue-cccccccc', queue: [{ id: 'ABCDEF01-2345-6789-ABCD-EF0123456789' }], order: undefined, index: 0 }));
  assert.equal((await api('GET', '/api/listening', KID)).body.state.queue[0].id, 'abcdef0123456789abcdef0123456789');
});

test('bad saves are refused', async () => {
  for (const bad of [
    spot({ queue: [] }),
    spot({ index: 3 }),
    spot({ order: [0, 1, 5] }),
    spot({ queue: [{ id: 'not-an-id' }] }),
    spot({ repeat: 'sometimes' }),
    spot({ position: -1 }),
    spot({ deviceId: '' }),
  ]) {
    assert.equal((await api('PUT', '/api/listening', KID, bad)).status, 400);
  }
  assert.equal((await api('GET', '/api/listening?brief=1', KID)).body.state.queueId, 'queue-cccccccc');
});

test('a long queue fits', async () => {
  const queue = Array.from({ length: 10_000 }, (_, i) => ({ id: song(i + 1) }));
  const r = await api('PUT', '/api/listening', KID, spot({ queueId: 'queue-long0000', queue, order: undefined, index: 9_999 }));
  assert.equal(r.status, 200);
  assert.equal((await api('GET', '/api/listening?brief=1', KID)).body.state.length, 10_000);
  assert.equal((await api('PUT', '/api/listening', KID, spot({ queue: [...queue, { id: song(10_001) }], order: undefined }))).status, 400);
});

test('the spot is still there after the server restarts', async () => {
  proc.kill();
  await new Promise((r) => proc.once('exit', r));
  await start();
  assert.equal((await api('GET', '/api/listening?brief=1', KID)).body.state.queueId, 'queue-long0000');
});

test('forgetting clears it, for that person only', async () => {
  assert.deepEqual((await api('DELETE', '/api/listening', KID)).body, { ok: true });
  assert.deepEqual((await api('GET', '/api/listening', KID)).body, { state: null });
  assert.equal((await api('GET', '/api/listening?brief=1', ADMIN)).body.state.queueId, 'queue-admin000');
});
