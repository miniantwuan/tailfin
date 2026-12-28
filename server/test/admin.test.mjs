// Admin pages in the browser (/admin): sign-in with a Jellyfin admin account, the overview, and beets
// lookups handed to the beets helper (tools/beets/agent.py), which is run here against a fake `beet`.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { startMockUpstreams } from './mock-upstreams.mjs';
import { freePort } from './free-port.mjs';

const TOKEN = 'b'.repeat(40);
const SEERR_KEY = 'seerr-secret-key-value';
const AGENT = fileURLToPath(new URL('../../tools/beets/agent.py', import.meta.url));
let up;
const servers = [];

async function startServer(env) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    env: {
      ...process.env,
      PUBLIC_URL: '',
      JELLYFIN_PUBLIC_URL: '',
      LIBRARIAN_TOKEN: '',
      ADMIN_PAGE: '',
      PORT: String(port),
      JELLYFIN_URL: `http://127.0.0.1:${up.port}`,
      DATA_DIR: mkdtempSync(join(tmpdir(), 'twuanflix-admin-test-')),
      LOG_LEVEL: 'silent',
      ADMIN_TRIES_PER_HOUR: '100',
      ADMIN_WRONG_PER_ACCOUNT: '100',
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

const post = (base, path, body, headers = {}) =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, ...headers }, body: JSON.stringify(body) });

async function signIn(base, username = 'admin', password = 'adminpw') {
  const res = await post(base, '/admin/sign-in', { username, password });
  const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
  return { res, cookie };
}

const helper = (base, path, body, token = TOKEN) => post(base, path, body, { authorization: `Bearer ${token}` });

let A; // pages on, beets helper on
let B; // pages on, no librarian token
before(async () => {
  up = await startMockUpstreams();
  A = await startServer({ LIBRARIAN_TOKEN: TOKEN, SEERR_URL: `http://127.0.0.1:${up.port}/seerr`, SEERR_API_KEY: SEERR_KEY });
  B = await startServer({});
});
after(async () => {
  for (const s of servers) s.kill();
  await up.close?.();
});

test('the page is a sign-in form until an admin signs in, and only runs its own script', async () => {
  const res = await fetch(A + '/admin');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Sign in with a Jellyfin admin account/);
  assert.doesNotMatch(html, /Signed in as/);
  assert.match(res.headers.get('content-security-policy'), /default-src 'none'.*script-src 'sha256-.*frame-ancestors 'none'/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  for (const path of ['/admin/overview', '/admin/beets', '/admin/beets/jobs/1']) assert.equal((await fetch(A + path)).status, 401, path);
  assert.equal((await post(A, '/admin/beets/jobs', { action: 'tag-scan' })).status, 401);
});

test('sign-in: wrong password, not an admin, another site, then an admin', async () => {
  const wrong = await signIn(A, 'admin', 'nope');
  assert.equal(wrong.res.status, 401);
  assert.equal((await wrong.res.json()).error, 'Wrong username or password.');
  assert.equal(wrong.cookie, '');

  const kid = await signIn(A, 'kid', 'kidpw');
  assert.equal(kid.res.status, 403);
  assert.deepEqual(await kid.res.json(), { error: 'This page is for admins only.', notAdmin: true });
  assert.equal(kid.cookie, '');

  const elsewhere = await post(A, '/admin/sign-in', { username: 'admin', password: 'adminpw' }, { origin: 'https://evil.example' });
  assert.equal(elsewhere.status, 403);

  const { res, cookie } = await signIn(A);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('set-cookie'), /^tf_admin=[\w-]{20,}; Max-Age=14400; HttpOnly; SameSite=Strict$/);
  const page = await (await fetch(A + '/admin', { headers: { cookie } })).text();
  assert.match(page, /Signed in as Admin/);

  assert.equal((await post(A, '/admin/sign-out', {}, { cookie })).status, 204);
  assert.equal((await fetch(A + '/admin/overview', { headers: { cookie } })).status, 401);
});

test('overview: what is on, what an off feature needs by name, and never a key', async () => {
  const { cookie } = await signIn(A);
  const res = await fetch(A + '/admin/overview', { headers: { cookie } });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(!text.includes(SEERR_KEY) && !text.includes(TOKEN), 'no key or token in the answer');
  const o = JSON.parse(text);
  const feature = (name) => o.features.find((f) => f.name === name);
  assert.deepEqual(feature('Movie and TV requests'), { name: 'Movie and TV requests', on: true, needs: [] });
  assert.deepEqual(feature('Music requests'), { name: 'Music requests', on: false, needs: ['LIDARR_URL', 'LIDARR_API_KEY'] });
  assert.deepEqual(feature('Librarian (tags new music)').needs, ['JELLYFIN_ADMIN_API_KEY']);
  assert.equal(feature('Beets in the browser').on, true);
  assert.equal(o.addresses.find((a) => a.name === 'Seerr').value, `http://127.0.0.1:${up.port}/seerr`);
  assert.equal(o.addresses.find((a) => a.name === 'Lidarr').value, null);
  assert.equal(o.numbers.find((n) => n.name === 'Music requests waiting for approval').value, 0);
  assert.equal(o.librarian, null);
  assert.ok(Date.parse(o.server.startedAt) <= Date.now());
});

test('ADMIN_PAGE=off: no pages at all', async () => {
  const off = await startServer({ ADMIN_PAGE: 'off', LIBRARIAN_TOKEN: TOKEN });
  assert.equal((await fetch(off + '/admin')).status, 404);
  assert.equal((await post(off, '/admin/sign-in', { username: 'admin', password: 'adminpw' })).status, 404);
  assert.equal((await fetch(off + '/api/health').then((r) => r.json())).features.adminPage, false);
});

test('beets without the shared secret: the page says so, nothing can be queued, no helper paths', async () => {
  const { cookie } = await signIn(B);
  const b = await (await fetch(B + '/admin/beets', { headers: { cookie } })).json();
  assert.equal(b.enabled, false);
  assert.equal((await post(B, '/admin/beets/jobs', { action: 'tag-scan' }, { cookie })).status, 409);
  assert.equal((await helper(B, '/hooks/beets/next', {})).status, 404);
});

test('beets jobs: only the listed read-only actions, collected by the helper with the shared secret', async () => {
  const { cookie } = await signIn(A);
  const get = async (path) => (await fetch(A + path, { headers: { cookie } })).json();
  assert.deepEqual((await get('/admin/beets')).actions.map((a) => a.id), ['search', 'tag-scan', 'librarian-preview', 'log']);
  assert.equal((await get('/admin/beets')).helper.connected, false);

  for (const bad of [{ action: 'import' }, { action: 'write' }, { action: 'search' }, { action: 'search', args: { query: ' ' } }, { action: 'log', args: { name: '../../etc/passwd' } }, {}]) {
    assert.equal((await post(A, '/admin/beets/jobs', bad, { cookie })).status, 400, JSON.stringify(bad));
  }
  assert.equal((await post(A, '/admin/beets/jobs', { action: 'tag-scan' }, { cookie, origin: 'https://evil.example' })).status, 403);

  assert.equal((await helper(A, '/hooks/beets/next', {}, 'wrong'.repeat(8))).status, 401);
  assert.equal((await helper(A, '/hooks/beets/result', { id: 1, ok: true, output: 'x' }, '')).status, 401);

  const queued = await post(A, '/admin/beets/jobs', { action: 'search', args: { query: 'artist:nirvana', kind: 'songs' } }, { cookie });
  assert.equal(queued.status, 202);
  const job = await queued.json();
  assert.equal(job.status, 'queued');
  assert.equal(job.requestedBy, 'Admin');

  const next = await (await helper(A, '/hooks/beets/next', { agent: '1', host: 'beets', beets: 'beets version 2.14.1', stats: { Albums: '12' } })).json();
  assert.deepEqual(next.job, { id: job.id, action: 'search', args: { kind: 'songs', query: 'artist:nirvana' } });
  const seen = await get('/admin/beets');
  assert.equal(seen.helper.connected, true);
  assert.equal(seen.helper.beets, 'beets version 2.14.1');
  assert.equal(seen.helper.stats.Albums, '12');
  assert.equal(seen.jobs[0].status, 'running');
  assert.equal(seen.jobs[0].output, undefined);

  assert.deepEqual(await (await helper(A, '/hooks/beets/result', { id: job.id, ok: true, output: 'Nirvana - Nevermind - Lithium [Grunge]' })).json(), { saved: true });
  const done = await get(`/admin/beets/jobs/${job.id}`);
  assert.equal(done.status, 'done');
  assert.equal(done.output, 'Nirvana - Nevermind - Lithium [Grunge]');
  // A second result for the same job changes nothing.
  assert.equal((await helper(A, '/hooks/beets/result', { id: job.id, ok: false, output: 'late' })).status, 404);
  assert.equal((await get(`/admin/beets/jobs/${job.id}`)).output, 'Nirvana - Nevermind - Lithium [Grunge]');
  assert.equal((await fetch(A + '/admin/beets/jobs/9999', { headers: { cookie } })).status, 404);
});

test('a waiting helper is handed a job the moment one is queued; a job it lost is marked failed', async () => {
  const { cookie } = await signIn(A);
  const started = Date.now();
  const waiting = helper(A, '/hooks/beets/next', {}).then((r) => r.json());
  await new Promise((r) => setTimeout(r, 300));
  const job = await (await post(A, '/admin/beets/jobs', { action: 'log' }, { cookie })).json();
  const got = await waiting;
  assert.deepEqual(got.job, { id: job.id, action: 'log', args: { name: 'librarian' } });
  assert.ok(Date.now() - started < 5000, 'did not wait out the 25 seconds');

  // The helper comes back for work without having reported: it restarted mid-job.
  const second = await (await post(A, '/admin/beets/jobs', { action: 'tag-scan' }, { cookie })).json();
  const next = await (await helper(A, '/hooks/beets/next', {})).json();
  assert.equal(next.job.id, second.id);
  const lost = await (await fetch(A + `/admin/beets/jobs/${job.id}`, { headers: { cookie } })).json();
  assert.equal(lost.status, 'failed');
  assert.match(lost.output, /restarted before this finished/);
  await helper(A, '/hooks/beets/result', { id: second.id, ok: true, output: '' });
});

test('the real helper (agent.py) runs a search through a fake beet, and refuses nothing it was sent', async (t) => {
  if (spawnSync('python3', ['--version']).status !== 0) return t.skip('python3 is not installed');
  const dir = mkdtempSync(join(tmpdir(), 'twuanflix-fake-beet-'));
  const beet = join(dir, 'beet');
  // Prints its arguments one per line, so the test can see exactly what the helper ran.
  writeFileSync(beet, '#!/bin/sh\nif [ "$1" = version ]; then echo "beets version 9.9.9"; exit 0; fi\nif [ "$1" = stats ]; then echo "Tracks: 3"; echo "Albums: 2"; exit 0; fi\nfor a in "$@"; do echo "arg=$a"; done\n');
  chmodSync(beet, 0o755);
  const { cookie } = await signIn(A);
  const job = await (await post(A, '/admin/beets/jobs', { action: 'search', args: { query: '-x "the wall"; rm -rf /' } }, { cookie })).json();
  const run = spawnSync('python3', [AGENT, '--once'], {
    env: { ...process.env, TWUANFLIX_URL: A, LIBRARIAN_TOKEN: TOKEN, BEET: beet, BEETSDIR: dir, LIBRARIAN_REPORT: dir, LIBRARIAN_TIMER: 'no-such.timer' },
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const done = await (await fetch(A + `/admin/beets/jobs/${job.id}`, { headers: { cookie } })).json();
  assert.equal(done.status, 'done', done.output);
  // One fixed command; the search words arrive as plain arguments after "--", never through a shell.
  assert.deepEqual(done.output.split('\n').filter((l) => l.startsWith('arg=')), [
    'arg=ls',
    'arg=-a',
    'arg=-f',
    'arg=$albumartist - $album ($year) [$genre]',
    'arg=--',
    'arg=-x',
    'arg=the wall;',
    'arg=rm',
    'arg=-rf',
    'arg=/',
  ]);
  const b = await (await fetch(A + '/admin/beets', { headers: { cookie } })).json();
  assert.equal(b.helper.beets, 'beets version 9.9.9');
  assert.deepEqual(b.helper.stats, { Tracks: '3', Albums: '2' });
});

test('the helper reports the librarian timer as UTC times the page can show in local time', async (t) => {
  if (spawnSync('python3', ['--version']).status !== 0) return t.skip('python3 is not installed');
  const dir = mkdtempSync(join(tmpdir(), 'twuanflix-fake-systemd-'));
  const beet = join(dir, 'beet');
  writeFileSync(beet, '#!/bin/sh\necho "beets version 9.9.9"\n');
  chmodSync(beet, 0o755);
  // A timer set by "every 30 minutes": no wall-clock next run, only time since boot (here: 10 minutes from now).
  const systemctl = join(dir, 'systemctl');
  writeFileSync(
    systemctl,
    '#!/usr/bin/env python3\nimport sys, time\nassert sys.argv[1:4] == ["show", "lib.timer", "--timestamp=unix"], sys.argv\n' +
      'print("ActiveState=active")\nprint("LastTriggerUSec=@1797780543")\nprint("NextElapseUSecRealtime=")\n' +
      's = time.monotonic() + 600\nprint(f"NextElapseUSecMonotonic={int(s // 3600)}h {int(s % 3600 // 60)}min {s % 60:.3f}s")\n',
  );
  chmodSync(systemctl, 0o755);
  const { cookie } = await signIn(A);
  await post(A, '/admin/beets/jobs', { action: 'log' }, { cookie });
  const run = spawnSync('python3', [AGENT, '--once'], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TWUANFLIX_URL: A, LIBRARIAN_TOKEN: TOKEN, BEET: beet, BEETSDIR: dir, LIBRARIAN_REPORT: dir, LIBRARIAN_TIMER: 'lib.timer' },
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const { timer } = (await (await fetch(A + '/admin/beets', { headers: { cookie } })).json()).helper;
  assert.equal(timer.active, 'active');
  assert.equal(timer.last, new Date(1797780543 * 1000).toISOString().replace('.000Z', 'Z'));
  const minutesAhead = (Date.parse(timer.next) - Date.now()) / 60_000;
  assert.ok(minutesAhead > 8 && minutesAhead < 11, `next run ${timer.next} is ${minutesAhead} minutes ahead`);
});
