// The optional notice when a problem report arrives (src/notify.ts): one POST to REPORT_NOTIFY_URL for a
// new report, in the shape the address expects, never for an edited report, and never in the way of the
// report itself. Off without the setting.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { startMockUpstreams } from './mock-upstreams.mjs';
import { freePort } from './free-port.mjs';

const KID = { Authorization: 'Bearer kidtok' };
const servers = [];
let up, hook, hookUrl, text, discord, off, dead;
const got = [];

// The receiver: records every request; "/refuse" answers 500.
function startHook() {
  return new Promise((resolve) => {
    const s = createServer(async (req, res) => {
      let body = '';
      for await (const c of req) body += c;
      got.push({ method: req.method, path: req.url, headers: req.headers, body });
      res.writeHead(req.url.startsWith('/refuse') ? 500 : 200);
      res.end('ok');
    });
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
}

async function startServer(env) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    env: {
      ...process.env,
      PORT: String(port),
      PUBLIC_URL: '',
      JELLYFIN_PUBLIC_URL: '',
      JELLYFIN_URL: `http://127.0.0.1:${up.port}`,
      GITHUB_TOKEN: '',
      GITHUB_REPO: '',
      LIBRARIAN_TOKEN: '',
      ADMIN_PAGE: '',
      ADMIN_TRIES_PER_HOUR: '100',
      ADMIN_WRONG_PER_ACCOUNT: '100',
      REPORT_NOTIFY_URL: '',
      REPORT_NOTIFY_TOKEN: '',
      REPORT_NOTIFY_FORMAT: '',
      DATA_DIR: mkdtempSync(join(tmpdir(), 'twuanflix-notices-')),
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
  throw new Error('server did not start');
}

const report = (base, body) =>
  fetch(base + '/api/problems', { method: 'POST', headers: { ...KID, 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function admin(base) {
  const res = await fetch(base + '/admin/sign-in', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ username: 'admin', password: 'adminpw' }),
  });
  const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
  return {
    get: (path) => fetch(base + path, { headers: { cookie } }).then((r) => r.json()),
    post: (path) => fetch(base + path, { method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' }, body: '{}' }),
  };
}

/** Notices are sent after the answer, so wait for them to land. */
async function arrived(path, count = 1) {
  for (let i = 0; i < 40; i++) {
    const hits = got.filter((g) => g.path === path);
    if (hits.length >= count) return hits;
    await new Promise((r) => setTimeout(r, 50));
  }
  return got.filter((g) => g.path === path);
}

const SONG = { type: 'song', id: 'a'.repeat(32), title: 'Intro – Über', by: 'Radiohead', detail: 'Kid A' };

before(async () => {
  up = await startMockUpstreams();
  hook = await startHook();
  hookUrl = `http://127.0.0.1:${hook.address().port}`;
  text = await startServer({ REPORT_NOTIFY_URL: `${hookUrl}/topic/`, REPORT_NOTIFY_TOKEN: 'tk_secret', PUBLIC_URL: 'https://media.example.test/tailfin/' });
  discord = await startServer({ REPORT_NOTIFY_URL: `${hookUrl}/discord`, REPORT_NOTIFY_FORMAT: 'discord' });
  off = await startServer({});
  dead = await startServer({ REPORT_NOTIFY_URL: `${hookUrl}/refuse` });
});
after(() => {
  for (const s of servers) s.kill();
  hook?.close();
  up?.close();
});

test('a new report sends one plain-text notice with a title, a link to the admin pages and the token', async () => {
  const res = await report(text, { item: SONG, problem: 'bad-sound', note: 'Skips near the end', redownload: true, device: { model: 'Pixel 8' } });
  assert.equal(res.status, 201);
  const [n] = await arrived('/topic/');
  assert.equal(n.method, 'POST');
  assert.equal(n.headers.title, 'Problem report');
  assert.equal(n.headers.click, 'https://media.example.test/tailfin/admin#reports');
  assert.equal(n.headers.authorization, 'Bearer tk_secret');
  assert.match(n.headers['content-type'], /^text\/plain/);
  assert.equal(n.body, 'Song: Intro – Über · Radiohead · Kid A\nSounds bad or cuts off · Asks for a new copy\n“Skips near the end”\nFrom Kid');
  // No ids and nothing about the phone.
  assert.doesNotMatch(n.body, /aaaaaaaa|Pixel/);
});

test('changing an open report does not send a second notice', async () => {
  const res = await report(text, { item: SONG, problem: 'wont-play' });
  assert.equal(res.status, 200);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(got.filter((g) => g.path === '/topic/').length, 1);
});

test('the Discord shape is JSON with the words in "content", and cannot ping anyone', async () => {
  await report(discord, { item: { type: 'movie', id: 'b'.repeat(32), title: 'Paper Moon', detail: '1973' }, problem: 'wrong-video' });
  const [n] = await arrived('/discord');
  assert.match(n.headers['content-type'], /^application\/json/);
  const body = JSON.parse(n.body);
  assert.equal(body.content, "**Problem report**\nMovie: Paper Moon · 1973\nIt's the wrong movie\nFrom Kid");
  assert.deepEqual(body.allowed_mentions, { parse: [] });
  assert.equal(n.headers.authorization, undefined);
});

test('a receiver that refuses or is gone never gets in the way of the report', async () => {
  const res = await report(dead, { item: SONG, problem: 'wont-play' });
  assert.equal(res.status, 201);
  const a = await admin(dead);
  assert.equal((await a.get('/admin/problems')).open.length, 1);
});

test('without the setting nothing is sent, and the admin pages say what to set', async () => {
  const before = got.length;
  assert.equal((await report(off, { item: SONG, problem: 'wont-play' })).status, 201);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(got.length, before);
  assert.equal((await fetch(off + '/api/health').then((r) => r.json())).features.reportNotices, false);
  const a = await admin(off);
  assert.equal((await a.get('/admin/problems')).notices, false);
  const row = (await a.get('/admin/overview')).features.find((f) => f.name === 'Notices for new problem reports');
  assert.equal(row.on, false);
  assert.deepEqual(row.needs, ['REPORT_NOTIFY_URL']);
  assert.equal((await a.post('/admin/problems/test-notice')).status, 409);
});

test('an admin can send a test notice; a failure says so', async () => {
  const a = await admin(text);
  assert.equal((await a.get('/admin/problems')).notices, true);
  const count = got.filter((g) => g.path === '/topic/').length;
  const ok = await a.post('/admin/problems/test-notice');
  assert.equal(ok.status, 200);
  const hits = await arrived('/topic/', count + 1);
  assert.equal(hits.at(-1).headers.title, 'Problem report (test)');
  assert.match(hits.at(-1).body, /sent by Admin/);

  const b = await admin(dead);
  const failed = await b.post('/admin/problems/test-notice');
  assert.equal(failed.status, 502);
  assert.match((await failed.json()).error, /REPORT_NOTIFY_URL/);
  // Not signed in, or from another site: refused.
  assert.equal((await fetch(text + '/admin/problems/test-notice', { method: 'POST' })).status, 401);
});

test('the address and the token never appear in what the server tells anyone', async () => {
  const a = await admin(text);
  const all = JSON.stringify([await a.get('/admin/overview'), await a.get('/admin/problems'), await fetch(text + '/api/health').then((r) => r.json())]);
  assert.doesNotMatch(all, /tk_secret|\/topic\//);
});
