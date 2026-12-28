// Librarian hook: the beets LXC reports tagged and skipped albums; the server checks the shared
// secret, asks Jellyfin to re-read the tagged albums (replacing their old tags), tells it about albums
// it doesn't have yet, and lists skipped albums on one GitHub issue.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { startMockJellyfinAdmin } from './mock-jellyfin-admin.mjs';
import { freePort } from './free-port.mjs';

const TOKEN = 'l'.repeat(40);
const ADMIN_KEY = 'jf-admin-key';
let jf, gh, server, base;
const ghCalls = [];

function fake(handler, calls) {
  return createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: data ? JSON.parse(data) : undefined });
      handler(req, res);
    });
  });
}

async function hook(body, token = TOKEN) {
  const res = await fetch(base + '/hooks/librarian', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

before(async () => {
  jf = await startMockJellyfinAdmin({ apiKey: ADMIN_KEY });
  // Fake GitHub: create issue (201 + number) and comment (201).
  let next = 7;
  gh = fake((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST' && req.url === '/repos/owner/app/issues') {
      res.statusCode = 201;
      return res.end(JSON.stringify({ number: next++ }));
    }
    if (req.method === 'POST' && /^\/repos\/owner\/app\/issues\/\d+\/comments$/.test(req.url)) {
      res.statusCode = 201;
      return res.end('{"id":1}');
    }
    res.statusCode = 404;
    res.end('{"message":"Not Found"}');
  }, ghCalls);
  await new Promise((r) => gh.listen(0, '127.0.0.1', r));
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    env: {
      ...process.env,
      PORT: String(port),
      JELLYFIN_URL: `http://127.0.0.1:${jf.port}`,
      JELLYFIN_ADMIN_API_KEY: ADMIN_KEY,
      LIBRARIAN_TOKEN: TOKEN,
      GITHUB_TOKEN: 'gh-test-token',
      GITHUB_REPO: 'owner/app',
      GITHUB_API_URL: `http://127.0.0.1:${gh.address().port}`,
      DATA_DIR: mkdtempSync(join(tmpdir(), 'twuanflix-librarian-')),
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
  jf?.close();
  gh?.close();
});

test('the health check says the librarian is on', async () => {
  const h = await (await fetch(base + '/api/health')).json();
  assert.equal(h.features.librarian, true);
});

test('a missing or wrong token is refused and nothing happens', async () => {
  assert.equal((await hook({ tagged: [{ folder: 'A/B' }] }, '')).status, 401);
  assert.equal((await hook({ tagged: [{ folder: 'A/B' }] }, 'x'.repeat(40))).status, 401);
  assert.equal((await hook({ tagged: [{ folder: 'A/B' }] }, TOKEN.slice(1))).status, 401);
  assert.equal(jf.calls.length, 0);
  assert.equal(ghCalls.length, 0);
});

test('a Jellyfin user token is not a librarian token', async () => {
  // /hooks is outside /api, so the Jellyfin sign-in check never runs; only the shared secret counts.
  const r = await hook({ tagged: [{ folder: 'A/B' }] }, 'kidtok');
  assert.equal(r.status, 401);
});

test('tagged albums Jellyfin has are re-read with their old tags replaced', async () => {
  const r = await hook({
    tagged: [
      { folder: 'The Beatles/Abbey Road', album: 'The Beatles - Abbey Road' },
      { folder: 'The Smashing Pumpkins/Mellon Collie' },
    ],
  });
  assert.equal(r.status, 202);
  assert.equal(r.body.scanned, true);
  assert.equal(r.body.refreshed, 2);
  const ids = jf.state.itemRefreshes.map((x) => x.id);
  assert.ok(ids.includes('1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f'), 'Abbey Road');
  assert.ok(ids.includes('2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f70'), 'Mellon Collie');
  assert.ok(!ids.includes('3e4f5a6b7c8d9e0f1a2b3c4d5e6f7081'), 'not the other Beatles album');
  assert.equal(jf.state.itemRefreshes[0].query.replaceallmetadata, 'true');
  assert.equal(jf.state.scans, 0, 'no whole-library scan');
  assert.equal(ghCalls.length, 0, 'nothing skipped, so no GitHub issue');
});

test('a tagged album Jellyfin has not seen yet is announced by path', async () => {
  const r = await hook({ tagged: [{ folder: 'Deftones/Private Music' }] });
  assert.equal(r.body.refreshed, 0);
  assert.equal(r.body.scanned, true);
  const update = jf.state.mediaUpdates.at(-1);
  assert.deepEqual(update.Updates, [{ Path: '/music/Deftones/Private Music', UpdateType: 'Modified' }]);
});

test('folders that climb out of the music folder are ignored', async () => {
  const before = jf.calls.length;
  const r = await hook({ tagged: [{ folder: '../etc' }, { folder: 'a/../../b' }, { folder: '' }] });
  assert.equal(r.status, 202);
  assert.equal(r.body.scanned, false);
  assert.equal(jf.calls.length, before);
});

test('nothing tagged means no Jellyfin calls', async () => {
  const before = jf.calls.length;
  const r = await hook({ tagged: [], skipped: [] });
  assert.equal(r.status, 202);
  assert.equal(r.body.scanned, false);
  assert.equal(jf.calls.length, before);
});

test('skipped albums go on one issue, then later runs comment on it', async () => {
  const first = await hook({ skipped: [{ folder: 'Some`Band/Demo\nTape', reason: 'no confident MusicBrainz match' }] });
  assert.equal(first.status, 202);
  assert.equal(first.body.issue, 7);
  const created = ghCalls.find((c) => c.url === '/repos/owner/app/issues');
  assert.equal(created.auth, 'Bearer gh-test-token');
  assert.equal(created.body.title, 'Librarian: new albums that need a look');
  assert.deepEqual(created.body.labels, ['librarian']);
  // Folder names can't break out of their code span.
  assert.match(created.body.body, /`Some'Band\/Demo'Tape`/);

  const second = await hook({ skipped: [{ folder: 'Other/Album' }] });
  assert.equal(second.body.issue, 7);
  const comment = ghCalls.find((c) => c.url === '/repos/owner/app/issues/7/comments');
  assert.match(comment.body.body, /1 new album couldn't be tagged/);
  assert.equal(ghCalls.filter((c) => c.url === '/repos/owner/app/issues').length, 1, 'still one issue');
});

test('a bad body is refused', async () => {
  const r = await hook({ tagged: 'nope' });
  assert.equal(r.status, 400);
});
