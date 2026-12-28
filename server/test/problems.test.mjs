// "Report a problem" on one song, episode or movie: anyone signed in can send one, the sender comes
// from the token, a repeat for the same item updates the open report, and admins read and mark them on
// the admin pages. A report never reaches Lidarr or Seerr, even when it suggests downloading again.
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
    headers: { ...headers, ...(body ? { 'content-type': 'application/json', origin: base } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {}
  return { status: res.status, body: json, text };
}

async function adminCookie() {
  const res = await fetch(base + '/admin/sign-in', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ username: 'admin', password: 'adminpw' }),
  });
  assert.equal(res.status, 200);
  return { cookie: (res.headers.get('set-cookie') ?? '').split(';')[0] };
}

const SONG = { type: 'song', id: 'AAAAAAAA-1111-2222-3333-444444444444', title: 'Intro', by: 'Radiohead', detail: 'Kid A', parentId: 'bbbbbbbb111122223333444444444444' };
const EPISODE = { type: 'episode', id: 'cccccccc111122223333444444444444', title: 'Pilot', by: 'Static Bloom', detail: 'S1 · E1' };
const MOVIE = { type: 'movie', id: 'dddddddd111122223333444444444444', title: 'Paper Moon', detail: '1973' };

before(async () => {
  up = await startMockUpstreams();
  const url = `http://127.0.0.1:${up.port}`;
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    env: {
      ...process.env,
      PORT: String(port),
      PUBLIC_URL: '',
      JELLYFIN_PUBLIC_URL: 'https://jellyfin.example.test/',
      JELLYFIN_URL: url,
      SEERR_URL: url,
      SEERR_API_KEY: 'seerr-key',
      LIDARR_URL: url,
      LIDARR_API_KEY: 'lidarr-key',
      GITHUB_TOKEN: '',
      GITHUB_REPO: '',
      LIBRARIAN_TOKEN: '',
      ADMIN_PAGE: '',
      ADMIN_TRIES_PER_HOUR: '100',
      ADMIN_WRONG_PER_ACCOUNT: '100',
      DATA_DIR: mkdtempSync(join(tmpdir(), 'twuanflix-problems-')),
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

test('is on with no extra settings, and says so to the app', async () => {
  assert.equal((await api('/api/health')).body.features.problemReports, true);
  assert.equal((await api('/api/me', { headers: KID })).body.features.problemReports, true);
});

test('needs a sign-in', async () => {
  const res = await api('/api/problems', { method: 'POST', body: { item: SONG, problem: 'wont-play' } });
  assert.equal(res.status, 401);
});

test('rejects a report that makes no sense', async () => {
  const bad = (body) => api('/api/problems', { method: 'POST', headers: KID, body }).then((r) => r.status);
  assert.equal(await bad({ item: SONG, problem: 'subtitles' }), 400, 'a song has no subtitles');
  assert.equal(await bad({ item: MOVIE, problem: 'wrong-song' }), 400);
  assert.equal(await bad({ item: SONG, problem: 'nope' }), 400);
  assert.equal(await bad({ item: SONG, problem: 'other' }), 400, '"Something else" needs a few words');
  assert.equal(await bad({ item: SONG, problem: 'other', note: 'hm' }), 400);
  assert.equal(await bad({ item: { ...SONG, id: '../../etc' }, problem: 'wont-play' }), 400);
  assert.equal(await bad({ item: { ...SONG, type: 'album' }, problem: 'wont-play' }), 400);
  assert.equal(await bad({ item: { ...SONG, title: '' }, problem: 'wont-play' }), 400);
  assert.equal(await bad({ problem: 'wont-play' }), 400);
});

test('a person reports a song; an admin sees it with who sent it', async () => {
  const sent = await api('/api/problems', {
    method: 'POST',
    headers: KID,
    body: {
      item: SONG,
      problem: 'bad-sound',
      note: '  Skips near the end  ',
      redownload: true,
      position: 83.6,
      device: { model: 'Pixel 8', os: 'android', osVersion: '16', appVersion: '0.9.0', build: '41' },
      // Never trusted: the sender is whoever the token says.
      from: 'Admin',
      user_name: 'Admin',
    },
  });
  assert.equal(sent.status, 201);
  assert.equal(sent.body.sent, true);

  const { cookie } = await adminCookie();
  const list = (await api('/admin/problems', { headers: { cookie } })).body;
  assert.equal(list.jellyfinUrl, 'https://jellyfin.example.test');
  assert.equal(list.open.length, 1);
  const r = list.open[0];
  assert.equal(r.id, sent.body.id);
  assert.equal(r.from, 'Kid');
  assert.deepEqual(r.item, { type: 'song', id: 'aaaaaaaa111122223333444444444444', title: 'Intro', by: 'Radiohead', detail: 'Kid A', parentId: 'bbbbbbbb111122223333444444444444' });
  assert.equal(r.problem, 'bad-sound');
  assert.equal(r.problemLabel, 'Sounds bad or cuts off');
  assert.equal(r.note, 'Skips near the end');
  assert.equal(r.redownload, true);
  assert.equal(r.position, 84);
  assert.equal(r.device.model, 'Pixel 8');
  assert.equal(r.status, 'open');
  assert.match(r.createdAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);

  const o = (await api('/admin/overview', { headers: { cookie } })).body;
  assert.equal(o.numbers.find((n) => n.name === 'Problem reports waiting').value, 1);
});

test('the same person reporting the same song again updates their open report', async () => {
  const again = await api('/api/problems', { method: 'POST', headers: KID, body: { item: SONG, problem: 'wont-play' } });
  assert.equal(again.status, 200);
  assert.equal(again.body.updated, true);
  const { cookie } = await adminCookie();
  const list = (await api('/admin/problems', { headers: { cookie } })).body;
  assert.equal(list.open.length, 1);
  assert.equal(list.open[0].id, again.body.id);
  assert.equal(list.open[0].problem, 'wont-play');
  assert.equal(list.open[0].redownload, false);
  assert.equal(list.open[0].note, '');

  // Someone else reporting it is a report of their own.
  const other = await api('/api/problems', { method: 'POST', headers: ADMIN, body: { item: SONG, problem: 'wrong-details' } });
  assert.equal(other.status, 201);
  assert.notEqual(other.body.id, again.body.id);
});

test('episodes and movies can be reported too', async () => {
  const ep = await api('/api/problems', { method: 'POST', headers: KID, body: { item: EPISODE, problem: 'subtitles', redownload: false } });
  assert.equal(ep.status, 201);
  const mv = await api('/api/problems', { method: 'POST', headers: KID, body: { item: MOVIE, problem: 'other', note: 'The picture is upside down', redownload: true } });
  assert.equal(mv.status, 201);
  const { cookie } = await adminCookie();
  const list = (await api('/admin/problems', { headers: { cookie } })).body;
  const movie = list.open.find((r) => r.id === mv.body.id);
  assert.equal(movie.item.type, 'movie');
  assert.equal(movie.problemLabel, 'Something else');
  const wrong = await api('/api/problems', { method: 'POST', headers: ADMIN, body: { item: MOVIE, problem: 'wrong-video' } });
  const wrongEp = await api('/api/problems', { method: 'POST', headers: ADMIN, body: { item: EPISODE, problem: 'wrong-video' } });
  const after = (await api('/admin/problems', { headers: { cookie } })).body.open;
  // The admin reads the words the person tapped.
  assert.equal(after.find((r) => r.id === wrong.body.id).problemLabel, "It's the wrong movie");
  assert.equal(after.find((r) => r.id === wrongEp.body.id).problemLabel, "It's the wrong episode");
  assert.equal(movie.redownload, true);
  assert.equal(list.open.find((r) => r.id === ep.body.id).item.by, 'Static Bloom');
});

test('only a signed-in admin can read or mark reports', async () => {
  assert.equal((await api('/admin/problems')).status, 401);
  assert.equal((await api('/admin/problems', { headers: KID })).status, 401, "the app's token is not an admin session");
  assert.equal((await api('/admin/problems/1', { method: 'POST', body: { status: 'done' } })).status, 401);
  // There is no way to read reports through the app's API.
  assert.equal((await api('/api/problems', { headers: ADMIN })).status, 404);

  const { cookie } = await adminCookie();
  const crossSite = await fetch(base + '/admin/problems/1', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example', cookie },
    body: JSON.stringify({ status: 'done' }),
  });
  assert.equal(crossSite.status, 403);
});

test('an admin marks a report fixed, dismisses one, and opens one again', async () => {
  const { cookie } = await adminCookie();
  const before = (await api('/admin/problems', { headers: { cookie } })).body;
  const [first, second] = before.open;
  const total = before.open.length;

  const done = await api(`/admin/problems/${first.id}`, { method: 'POST', headers: { cookie }, body: { status: 'done' } });
  assert.equal(done.status, 200);
  assert.equal(done.body.status, 'done');
  assert.equal(done.body.decidedBy, 'Admin');
  assert.ok(done.body.decidedAt);
  const dismissed = await api(`/admin/problems/${second.id}`, { method: 'POST', headers: { cookie }, body: { status: 'dismissed' } });
  assert.equal(dismissed.body.status, 'dismissed');

  let list = (await api('/admin/problems', { headers: { cookie } })).body;
  assert.equal(list.open.length, total - 2);
  assert.deepEqual(list.closed.map((r) => r.id).sort(), [first.id, second.id].sort());

  const reopened = await api(`/admin/problems/${second.id}`, { method: 'POST', headers: { cookie }, body: { status: 'open' } });
  assert.equal(reopened.body.status, 'open');
  assert.equal(reopened.body.decidedBy, undefined);
  list = (await api('/admin/problems', { headers: { cookie } })).body;
  assert.equal(list.open.length, total - 1);

  assert.equal((await api('/admin/problems/99999', { method: 'POST', headers: { cookie }, body: { status: 'done' } })).status, 404);
  assert.equal((await api(`/admin/problems/${first.id}`, { method: 'POST', headers: { cookie }, body: { status: 'deleted' } })).status, 400);
  assert.equal((await api('/admin/problems/abc', { method: 'POST', headers: { cookie }, body: { status: 'done' } })).status, 400);
});

test('once a report is closed, the same person can report that item again as a new report', async () => {
  const { cookie } = await adminCookie();
  const list = (await api('/admin/problems', { headers: { cookie } })).body;
  const closed = list.closed.find((r) => r.from === 'Kid');
  const again = await api('/api/problems', { method: 'POST', headers: KID, body: { item: { ...closed.item }, problem: 'wont-play', redownload: true } });
  assert.equal(again.status, 201);
  assert.notEqual(again.body.id, closed.id);
});

test('the admin page has a Reports tab', async () => {
  const { cookie } = await adminCookie();
  const page = await api('/admin', { headers: { cookie } });
  assert.match(page.text, /id="t-reports"/);
  assert.match(page.text, /Nothing is downloaded or deleted from here\./);
});

test('nothing reaches Lidarr or Seerr because of a report, even one that suggests downloading again', async () => {
  // Every report above went through by now, several with redownload: true, and some were marked fixed.
  // The admin sign-in (a POST to Jellyfin, then ending that session) is the only thing that isn't a read.
  const writes = up.calls
    .filter((c) => c.method !== 'GET' && !/^\/(Users\/AuthenticateByName|Sessions\/Logout)$/i.test(c.path))
    .map((c) => `${c.method} ${c.path}`);
  assert.deepEqual(writes, []);
});

test('too many reports in a short time are turned away, kindly', async () => {
  let last;
  for (let i = 0; i < 12; i++) {
    last = await api('/api/problems', {
      method: 'POST',
      headers: KID,
      body: { item: { ...MOVIE, id: `eeeeeeee1111222233334444444444${String(i).padStart(2, '0')}` }, problem: 'wont-play' },
    });
    if (last.status === 429) break;
  }
  assert.equal(last.status, 429);
  assert.match(last.body.error, /Try again in a little while/);
});
