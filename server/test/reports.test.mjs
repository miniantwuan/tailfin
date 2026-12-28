// Error reports: the server scrubs personal details, files one GitHub issue per distinct
// error, comments on repeats only now and then, and never fails the app's request.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { startMockGithub } from './mock-github.mjs';
import { startMockUpstreams } from './mock-upstreams.mjs';
import { freePort } from './free-port.mjs';

let up, gh, server, base, calls;

async function report(body, token = 'kidtok') {
  const res = await fetch(base + '/api/reports', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

before(async () => {
  up = await startMockUpstreams();
  // Fake GitHub (issues and comments as in the REST API docs; shared with the feedback tests).
  gh = await startMockGithub();
  calls = gh.calls;
  const url = `http://127.0.0.1:${up.port}`;
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    env: {
      ...process.env,
      PORT: String(port),
      JELLYFIN_URL: url,
      GITHUB_TOKEN: 'gh-test-token',
      GITHUB_REPO: 'owner/app',
      GITHUB_API_URL: gh.url,
      DATA_DIR: mkdtempSync(join(tmpdir(), 'twuanflix-reports-')),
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
  gh?.close();
});

const crash = {
  message: "Cannot read property 'uid' of undefined",
  stack: "TypeError: Cannot read property 'uid' of undefined\n    at syncCurrent (index.android.bundle:1:2345)\n    at onStatus (index.android.bundle:1:999)",
  kind: 'error',
  fatal: true,
  screen: '/player',
  version: '0.1.0',
  build: '15',
  platform: 'android',
  osVersion: '15',
  deviceId: 'dev-a',
};

test('reports need a signed-in user', async () => {
  const res = await fetch(base + '/api/reports', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 401);
});

test('a new error files one GitHub issue with the token and a label', async () => {
  const r = await report(crash);
  assert.equal(r.status, 202);
  assert.equal(r.body.filed, true);
  const issue = calls.find((c) => c.url === '/repos/owner/app/issues');
  assert.equal(issue.auth, 'Bearer gh-test-token');
  assert.match(issue.body.title, /^\[auto\] Cannot read property 'uid' of undefined/);
  assert.deepEqual(issue.body.labels, ['auto-report', 'android']);
  assert.match(issue.body.body, /closed the app/);
  assert.match(issue.body.body, /0\.1\.0 \(15\)/);
});

test('the same error again (different line numbers) does not file a second issue', async () => {
  const before = calls.length;
  const r = await report({ ...crash, stack: crash.stack.replace('2345', '7777'), deviceId: 'dev-b' });
  assert.equal(r.status, 202);
  assert.equal(r.body.filed, false); // counted, but no comment so soon after the issue was filed
  assert.equal(calls.length, before);
});

test('personal details never reach GitHub', async () => {
  await report({
    message: 'Request failed for http://192.168.1.50:8096/Items?api_key=abcdef123456 by kid',
    stack: 'Error\n    at call (https://jellyfin.example.net/web?token=secret123)\n    Authorization: Bearer supersecrettoken\n    contact me@example.com id 0123456789abcdef0123456789abcdef',
    deviceId: 'dev-c',
    platform: 'ios',
  });
  const sent = JSON.stringify(calls.at(-1).body);
  for (const leak of ['192.168.1.50', 'abcdef123456', 'jellyfin.example.net', 'secret123', 'supersecrettoken', 'me@example.com', '0123456789abcdef0123456789abcdef']) {
    assert.ok(!sent.includes(leak), `leaked ${leak}`);
  }
  assert.ok(sent.includes('[server]') && sent.includes('[removed]'));
});

test('the signed-in user name is removed', async () => {
  // The mock Jellyfin user for kidtok is named "Kid".
  await report({ message: 'Playlist for Kid failed to load', deviceId: 'dev-d', platform: 'ios' });
  const sent = JSON.stringify(calls.at(-1).body);
  assert.ok(!/\bKid\b/.test(sent), sent);
});

test('GitHub being down never fails the app', async () => {
  gh.knobs.failNext = 1;
  const r = await report({ message: 'Something new broke', deviceId: 'dev-e' });
  assert.equal(r.status, 202);
  assert.equal(r.body.filed, false);
});

test('bad input is rejected, not filed', async () => {
  const r = await report({ stack: 'no message' });
  assert.equal(r.status, 400);
});

test('the same bug in a new build (different shortened names) stays on one issue', async () => {
  const issuesBefore = calls.filter((c) => c.url === '/repos/owner/app/issues').length;
  const msg = { message: 'Queue entry missing', platform: 'android' };
  await report({ ...msg, stack: 'Error: Queue entry missing\n    at t (bundle:1:10)\n    at Bo (bundle:1:20)\n    at syncCurrent (bundle:1:30)', deviceId: 'dev-f' });
  await report({ ...msg, stack: 'Error: Queue entry missing\n    at x (bundle:1:99)\n    at Qz (bundle:1:88)\n    at syncCurrent (bundle:1:77)', deviceId: 'dev-g' });
  assert.equal(calls.filter((c) => c.url === '/repos/owner/app/issues').length, issuesBefore + 1);
});
