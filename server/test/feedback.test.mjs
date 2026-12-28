// Send feedback (Settings › Send feedback): each report becomes a GitHub issue and a card in the
// "## New" column of BOARD.md; a screenshot is committed to the feedback-attachments branch and
// shown in the issue. Sender comes from the token, text is scrubbed, people are rate limited, and the
// whole thing is off without the GitHub settings.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { startMockGithub } from './mock-github.mjs';
import { startMockUpstreams } from './mock-upstreams.mjs';
import { freePort } from './free-port.mjs';

// The real board, with any cards already in New taken out, so each test sees only its own card.
const BOARD = readFileSync(new URL('../../BOARD.md', import.meta.url), 'utf8').replace(/(## New\n)(?:- \[[ x]\] .*\n)*/, '$1');
const SETTINGS_BLOCK = BOARD.slice(BOARD.indexOf('%% kanban:settings'));
const month = new Date().toISOString().slice(0, 7);

let up, gh, on, off;
const servers = [];

async function startServer(env) {
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    env: {
      ...process.env,
      PORT: String(port),
      JELLYFIN_URL: `http://127.0.0.1:${up.port}`,
      GITHUB_TOKEN: '',
      GITHUB_REPO: '',
      DATA_DIR: mkdtempSync(join(tmpdir(), 'twuanflix-feedback-')),
      LOG_LEVEL: 'silent',
      ...env,
    },
    stdio: 'inherit',
  });
  servers.push(child);
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(base + '/api/health')).ok) return base;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Twuanflix server did not start');
}

before(async () => {
  up = await startMockUpstreams();
  gh = await startMockGithub({ files: { 'BOARD.md': BOARD, 'README.md': '# app\n' } });
  [on, off] = await Promise.all([
    startServer({ GITHUB_TOKEN: 'gh-test-token', GITHUB_REPO: 'owner/app', GITHUB_API_URL: gh.url }),
    startServer({}),
  ]);
});

after(() => {
  for (const s of servers) s.kill();
  up?.close();
  gh?.close();
});

async function send(body, { token = 'admintok', base = on } = {}) {
  const res = await fetch(base + '/api/feedback', {
    method: 'POST',
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

const device = { model: 'iPhone 15 Pro', os: 'ios', osVersion: '18.2', appVersion: '0.1.0', build: '42' };
const bug = {
  kind: 'bug',
  text: 'The queue skips a song\nwhen I tap next twice quickly on the lock screen.',
  device,
  screen: '/album/abc',
  playing: { type: 'song', title: 'Reckoner', artist: 'Radiohead', album: 'In Rainbows', source: 'In Rainbows' },
};
// Smallest valid PNG (1×1) and a JPEG header, as the phone sends them (base64, no data: prefix).
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 1), Buffer.from([0xff, 0xd9])]);

const board = () => gh.file('BOARD.md').toString('utf8');
const issuesCalls = () => gh.calls.filter((c) => c.method === 'POST' && c.url === '/repos/owner/app/issues');
/** Lines of the "## New" column. */
const ideas = () => {
  const lines = board().split('\n');
  const i = lines.indexOf('## New');
  const j = lines.findIndex((l, k) => k > i && l.startsWith('## '));
  return lines.slice(i + 1, j).filter((l) => l.trim());
};

test('feedback needs a signed-in user', async () => {
  const r = await send(bug, { token: null });
  assert.equal(r.status, 401);
  assert.equal(issuesCalls().length, 0);
});

test('the feedback flag follows the GitHub settings', async () => {
  const onHealth = await (await fetch(on + '/api/health')).json();
  const offHealth = await (await fetch(off + '/api/health')).json();
  assert.equal(onHealth.features.feedback, true);
  assert.equal(offHealth.features.feedback, false);
  const me = await (await fetch(off + '/api/me', { headers: { Authorization: 'Bearer kidtok' } })).json();
  assert.equal(me.features.feedback, false);
  const r = await send(bug, { base: off });
  assert.equal(r.status, 404);
});

test('a bug becomes an issue from the signed-in user, and a card under New', async () => {
  const before = board();
  const r = await send({ ...bug, user: 'Mallory', sender: 'Mallory' });
  assert.equal(r.status, 201);
  assert.deepEqual(r.body, { sent: true, issue: 1, board: true });
  const call = issuesCalls().at(-1);
  assert.equal(call.auth, 'Bearer gh-test-token');
  assert.equal(call.body.title, '[bug] The queue skips a song');
  assert.deepEqual(call.body.labels, ['feedback', 'bug', 'ios']);
  const body = call.body.body;
  assert.match(body, /when I tap next twice quickly/);
  assert.match(body, /\*\*From:\*\* Admin/);
  assert.ok(!body.includes('Mallory'), 'sender must come from the token');
  assert.match(body, /\*\*Device:\*\* iPhone 15 Pro · ios 18\.2/);
  assert.match(body, /\*\*App:\*\* 0\.1\.0 \(build 42\)/);
  assert.match(body, /\*\*Playing:\*\* “Reckoner” by Radiohead · In Rainbows \(from In Rainbows\)/);
  assert.match(body, /\*\*Screen:\*\* `\/album\/abc`/);
  assert.ok(!/Screenshot/.test(body));
  // The card: exactly one new line, at the end of the New column; nothing else changed.
  assert.deepEqual(ideas(), ['- [ ] [bug] The queue skips a song #feedback #bug ([#1](https://github.com/owner/app/issues/1))']);
  const after = board().split('\n');
  const removed = after.filter((l) => !l.includes('#feedback'));
  assert.deepEqual(removed, before.split('\n'));
  assert.ok(board().endsWith(SETTINGS_BLOCK), 'Kanban settings block intact');
  // The board was updated with the sha GitHub gave, on the default branch.
  const put = gh.calls.find((c) => c.method === 'PUT' && c.url === '/repos/owner/app/contents/BOARD.md');
  assert.match(put.body.sha, /^[0-9a-f]{40}$/);
  assert.equal(put.body.branch, undefined);
});

test('a screenshot is committed to the attachments branch (made from the default branch) and shown in the issue', async () => {
  assert.equal(gh.hasBranch('feedback-attachments'), false);
  const r = await send({ kind: 'idea', text: 'A sleep timer that fades out slowly would be lovely.', device: { ...device, os: 'android', model: 'Pixel 8' }, screenshot: { data: PNG.toString('base64'), type: 'image/png' } });
  assert.equal(r.status, 201);
  assert.equal(gh.hasBranch('feedback-attachments'), true);
  const ref = gh.calls.find((c) => c.method === 'POST' && c.url === '/repos/owner/app/git/refs');
  assert.equal(ref.body.ref, 'refs/heads/feedback-attachments');
  const put = gh.calls.find((c) => c.method === 'PUT' && c.url.startsWith(`/repos/owner/app/contents/feedback/${month}/`));
  assert.ok(put, 'screenshot PUT');
  assert.equal(put.body.branch, 'feedback-attachments');
  assert.match(put.url, new RegExp(`/feedback/${month}/[0-9a-f-]{36}\\.png$`));
  const path = decodeURIComponent(put.url.replace('/repos/owner/app/contents/', ''));
  assert.deepEqual(gh.file(path, 'feedback-attachments'), PNG);
  assert.equal(gh.file(path, 'main'), undefined, 'never on the default branch');
  const issue = issuesCalls().at(-1).body;
  assert.equal(issue.title, '[idea] A sleep timer that fades out slowly would be lovely.');
  assert.deepEqual(issue.labels, ['feedback', 'idea', 'android']);
  assert.ok(issue.body.includes(`![Screenshot](https://github.com/owner/app/blob/feedback-attachments/${path}?raw=true)`), issue.body);
  assert.equal(ideas().at(-1), '- [ ] [idea] A sleep timer that fades out slowly would be lovely. #feedback #feature ([#2](https://github.com/owner/app/issues/2))');
});

test('the next screenshot reuses the branch', async () => {
  const refsBefore = gh.calls.filter((c) => c.url === '/repos/owner/app/git/refs').length;
  const r = await send({ ...bug, text: 'The artwork is blurry on the lock screen.', screenshot: { data: JPEG.toString('base64') } });
  assert.equal(r.status, 201);
  assert.equal(gh.calls.filter((c) => c.url === '/repos/owner/app/git/refs').length, refsBefore);
  assert.ok(gh.calls.some((c) => c.method === 'PUT' && /\/feedback\/.+\.jpg$/.test(c.url)));
});

test('a board conflict (someone else edited it) is retried once and keeps their change', async () => {
  gh.knobs.conflictOnce = 'BOARD.md';
  const r = await send({ ...bug, text: 'Downloads stop when the screen locks.' });
  assert.equal(r.status, 201);
  assert.equal(r.body.board, true);
  assert.match(board(), /## Roadmap Review\n- \[ \] Added by someone else meanwhile\n/);
  assert.match(ideas().at(-1), /^- \[ \] \[bug\] Downloads stop when the screen locks\. #feedback #bug \(\[#4\]/);
  assert.ok(board().endsWith(SETTINGS_BLOCK));
});

test('personal details and secrets never reach GitHub; mentions and board syntax are defused', async () => {
  const r = await send({
    ...bug,
    text: '#urgent [[secret]] Fails at https://jellyfin.example.net/web?api_key=abc123secret from 192.168.1.50:8096, mail me@example.com, token=sekrit99, cc @octocat id 0123456789abcdef0123456789abcdef',
    playing: { type: 'video', title: 'Severance', episode: 'S2 · E3 · Hello', on: 'Living Room TV' },
    screen: '/watch/show/0123456789abcdef0123456789abcdef',
  }, { token: 'kidtok' });
  assert.equal(r.status, 201);
  const sent = JSON.stringify(issuesCalls().at(-1).body) + board();
  for (const leak of ['jellyfin.example.net', 'abc123secret', '192.168.1.50', 'me@example.com', 'sekrit99', '0123456789abcdef0123456789abcdef', 'gh-test-token']) {
    assert.ok(!sent.includes(leak), `leaked ${leak}`);
  }
  assert.ok(!/@octocat/.test(sent), 'mention defused');
  assert.match(issuesCalls().at(-1).body.body, /\*\*Playing:\*\* Severance · S2 · E3 · Hello \(playing on Living Room TV\)/);
  const card = ideas().at(-1);
  assert.match(card, /^- \[ \] \[bug\] urgent secret Fails at server\/web\?api_key=removed /);
  assert.equal((card.match(/#/g) ?? []).length, 3, 'only #feedback, #bug and the issue link');
});

test('a board that can’t be written never fails the report', async () => {
  gh.knobs.failPaths.add('/repos/owner/app/contents/BOARD.md');
  const before = board();
  const r = await send({ ...bug, text: 'Lyrics scroll too fast on long songs.' }, { token: 'kidtok' });
  gh.knobs.failPaths.clear();
  assert.equal(r.status, 201);
  assert.equal(r.body.board, false);
  assert.equal(board(), before);
  assert.match(issuesCalls().at(-1).body.body, /\*\*From:\*\* Kid/);
});

test('a screenshot that can’t be saved still files the issue, saying so', async () => {
  gh.knobs.failPaths.add('/repos/owner/app/branches/feedback-attachments');
  const r = await send({ ...bug, text: 'Search misses songs with accents.', screenshot: { data: JPEG.toString('base64') } }, { token: 'kidtok' });
  gh.knobs.failPaths.clear();
  assert.equal(r.status, 201);
  const body = issuesCalls().at(-1).body.body;
  assert.match(body, /couldn’t be saved/);
  assert.ok(!body.includes('![Screenshot]'));
});

test('GitHub refusing the issue answers 502 and does not count against the person', async () => {
  gh.knobs.failPaths.add('/repos/owner/app/issues');
  const r = await send({ ...bug, text: 'This one should not be filed at all.' }, { token: 'kidtok' });
  gh.knobs.failPaths.clear();
  assert.equal(r.status, 502);
});

test('bad input is rejected before anything is filed', async () => {
  const n = issuesCalls().length;
  assert.equal((await send({ ...bug, text: 'too short' })).status, 400);
  assert.equal((await send({ ...bug, kind: 'rant' })).status, 400);
  assert.equal((await send({ ...bug, text: 'x'.repeat(4001) })).status, 400);
  assert.equal((await send({ ...bug, screenshot: { data: Buffer.from('GIF89a not allowed').toString('base64') } })).status, 400);
  assert.equal(issuesCalls().length, n);
});

test('an oversized screenshot is refused with 413', async () => {
  const n = issuesCalls().length;
  // Just over 5 MB of image (fits the request size limit, fails the image limit).
  const big = Buffer.concat([JPEG.subarray(0, 4), Buffer.alloc(5 * 1024 * 1024)]);
  assert.equal((await send({ ...bug, screenshot: { data: big.toString('base64') } })).status, 413);
  // Far over: refused by the request size limit from its Content-Length, before the body is read (the
  // server answers and closes, so only the headers are sent here; streaming 9 MB would race the close).
  const status = await new Promise((resolve, reject) => {
    const req = request(on + '/api/feedback', {
      method: 'POST',
      headers: { Authorization: 'Bearer admintok', 'content-type': 'application/json', 'content-length': String(9 * 1024 * 1024) },
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.flushHeaders();
  });
  assert.equal(status, 413);
  assert.equal(issuesCalls().length, n);
});

test('more than 5 in 10 minutes from one person answers 429; others can still send', async () => {
  // Kid has 3 filed so far (the refused one didn't count); Admin has 4.
  for (let i = 0; i < 2; i++) assert.equal((await send({ ...bug, text: `Rate limit check number ${i}` }, { token: 'kidtok' })).status, 201);
  const r = await send({ ...bug, text: 'One too many in a short time.' }, { token: 'kidtok' });
  assert.equal(r.status, 429);
  assert.match(r.body.error, /Try again/);
  assert.equal((await send({ ...bug, text: 'Admin can still send feedback.' })).status, 201);
});
