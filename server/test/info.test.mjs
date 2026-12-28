// One address: GET /api/info (public) and the addresses /api/me offers signed-in apps.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { startMockUpstreams } from './mock-upstreams.mjs';
import { freePort } from './free-port.mjs';

const KID = { Authorization: 'Bearer kidtok' };
let up;
const servers = [];

/** Starts a Twuanflix server with these extra settings; resolves to its base address. */
async function startServer(env) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    env: {
      ...process.env,
      JELLYFIN_PUBLIC_URL: '',
      PUBLIC_URL: '',
      JELLYFIN_VIDEO_URL: '',
      PORT: String(port),
      JELLYFIN_URL: `http://127.0.0.1:${up.port}`,
      DATA_DIR: mkdtempSync(join(tmpdir(), 'twuanflix-info-test-')),
      LOG_LEVEL: 'silent',
      ...env,
    },
    stdio: 'inherit',
  });
  servers.push(proc);
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(base + '/api/health')).ok) return base;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Twuanflix server did not start');
}

async function get(base, path, headers = {}) {
  const res = await fetch(base + path, { headers });
  return { status: res.status, body: await res.json() };
}

let withAddresses, bare, httpOnly;
before(async () => {
  up = await startMockUpstreams();
  [withAddresses, bare, httpOnly] = await Promise.all([
    startServer({ JELLYFIN_PUBLIC_URL: 'https://watch.example.test/', PUBLIC_URL: 'https://watch.example.test/twuanflix/' }),
    startServer({}),
    // http addresses are never offered: the app would send sign-ins over them.
    startServer({ JELLYFIN_PUBLIC_URL: 'http://watch.example.test', PUBLIC_URL: 'http://watch.example.test/twuanflix' }),
  ]);
});

after(() => {
  for (const s of servers) s.kill();
  up?.close();
});

test('/api/info needs no sign-in and says only which app this is and where Jellyfin is', async () => {
  const r = await get(withAddresses, '/api/info');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { app: 'twuanflix', jellyfinUrl: 'https://watch.example.test' });
  // A wrong token doesn't matter either: the route never looks at it.
  assert.equal((await get(withAddresses, '/api/info', { Authorization: 'Bearer nope' })).status, 200);
});

test('/api/info leaves out jellyfinUrl when JELLYFIN_PUBLIC_URL is not set (or not https)', async () => {
  assert.deepEqual((await get(bare, '/api/info')).body, { app: 'twuanflix' });
  assert.deepEqual((await get(httpOnly, '/api/info')).body, { app: 'twuanflix' });
});

test('the token check still covers every other route', async () => {
  assert.equal((await get(withAddresses, '/api/me')).status, 401);
  assert.equal((await get(withAddresses, '/%61pi/me')).status, 401);
});

test('/api/me offers the public Jellyfin and Twuanflix addresses when set', async () => {
  const me = await get(withAddresses, '/api/me', KID);
  assert.equal(me.status, 200);
  assert.equal(me.body.jellyfinUrl, 'https://watch.example.test');
  assert.equal(me.body.twuanflixUrl, 'https://watch.example.test/twuanflix');
});

test('/api/me offers no addresses when unset or not https', async () => {
  for (const base of [bare, httpOnly]) {
    const me = await get(base, '/api/me', KID);
    assert.equal(me.status, 200);
    assert.equal('jellyfinUrl' in me.body, false);
    assert.equal('twuanflixUrl' in me.body, false);
  }
});
