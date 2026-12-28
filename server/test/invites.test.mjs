// Invites end to end: an admin makes a link, someone signs up on the public page, the Jellyfin
// account gets only the chosen libraries, Seerr gets the user and quotas, the link can't be reused,
// expired accounts are disabled (not deleted) and can be extended, and the weekly album limit holds.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { startMockJellyfinAdmin } from './mock-jellyfin-admin.mjs';
import { startMockUpstreams } from './mock-upstreams.mjs';
import { freePort } from './free-port.mjs';

const ADMIN_KEY = 'jf-admin-key';
const ADMIN = { Authorization: 'Bearer admintok' };
const KID = { Authorization: 'Bearer kidtok' };
let up, jfAdmin, relay, server, base, dataDir;

async function api(path, { method = 'GET', headers = ADMIN, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: res.status, body: parsed, text };
}
const signUp = (code, username, password) => api(`/invite/${code}`, { method: 'POST', headers: {}, body: { username, password } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  up = await startMockUpstreams();
  jfAdmin = await startMockJellyfinAdmin({ apiKey: ADMIN_KEY });
  // One Jellyfin address for the server: admin-key calls go to the admin fake, user calls to the main fake.
  relay = http.createServer((req, res) => {
    const isAdmin = (req.headers.authorization ?? '').includes(`Token="${ADMIN_KEY}"`);
    const port = isAdmin ? jfAdmin.port : up.port;
    const fwd = http.request({ host: '127.0.0.1', port, path: req.url, method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    req.pipe(fwd);
  });
  await new Promise((r) => relay.listen(0, '127.0.0.1', r));
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  dataDir = mkdtempSync(join(tmpdir(), 'twuanflix-invites-'));
  server = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    env: {
      ...process.env,
      PORT: String(port),
      JELLYFIN_URL: `http://127.0.0.1:${relay.address().port}`,
      JELLYFIN_ADMIN_API_KEY: ADMIN_KEY,
      SEERR_URL: `http://127.0.0.1:${up.port}`,
      SEERR_API_KEY: 'seerr-key',
      LIDARR_URL: `http://127.0.0.1:${up.port}`,
      LIDARR_API_KEY: 'lidarr-key',
      MUSICBRAINZ_URL: `http://127.0.0.1:${up.port}`,
      PUBLIC_URL: 'https://twuanflix.example.net',
      EXPIRY_FIRST_CHECK_MS: '200',
      EXPIRY_CHECK_MS: '200',
      INVITE_TRIES_PER_HOUR: '30',
      DATA_DIR: dataDir,
      LOG_LEVEL: 'silent',
    },
    stdio: 'inherit',
  });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/api/health')).ok) return; } catch {}
    await sleep(100);
  }
  throw new Error('Twuanflix server did not start');
});

after(() => {
  server?.kill(); up?.close(); jfAdmin?.close(); relay?.close();
});

let invite;

test('only admins can manage invites', async () => {
  assert.equal((await api('/api/invites', { headers: KID })).status, 403);
  assert.equal((await api('/api/admin/libraries', { headers: KID })).status, 403);
  assert.equal((await api('/api/invites', { method: 'POST', headers: KID, body: { libraryIds: ['x'] } })).status, 403);
});

test('an admin picks libraries and creates a link', async () => {
  const libs = await api('/api/admin/libraries');
  assert.equal(libs.status, 200);
  const music = libs.body.libraries.find((l) => l.collectionType === 'music');
  assert.ok(music, JSON.stringify(libs.body));
  const res = await api('/api/invites', {
    method: 'POST',
    body: { note: 'Aunt Sue', libraryIds: [music.id], accountDays: 30, musicWeeklyLimit: 10, movieLimit: 3, movieDays: 7, tvLimit: 10, tvDays: 30 },
  });
  assert.equal(res.status, 201);
  assert.match(res.body.url, /^https:\/\/twuanflix\.example\.net\/invite\/[A-Za-z0-9_-]{22}$/);
  invite = { ...res.body.invite, libraryId: music.id };
  assert.equal(invite.status, 'unused');
});

test('the sign-up page greets them and is not cached', async () => {
  const res = await fetch(`${base}/invite/${invite.code}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const html = await res.text();
  assert.match(html, /<h1>Hi Aunt Sue<\/h1>/);
  // The test admin is literally called "Admin", so the page leaves the name out.
  assert.match(html, /You've been invited to Tailfin/);
  assert.doesNotMatch(html, /!</);
  assert.match(html, /autocomplete="new-password"/);
  assert.equal((await fetch(`${base}/invite/not-a-real-code`)).status, 410);
});

test('bad usernames and short passwords are refused without using up the link', async () => {
  assert.equal((await signUp(invite.code, 'a', 'longenough1')).status, 400);
  assert.equal((await signUp(invite.code, 'sue', 'short')).status, 400);
  const taken = await signUp(invite.code, 'mom', 'longenough1'); // "Mom" already exists, any case
  assert.equal(taken.status, 409);
  assert.match(taken.body.error, /taken/);
  const list = await api('/api/invites');
  assert.equal(list.body.invites.find((i) => i.code === invite.code).status, 'unused');
});

test('signing up creates a Jellyfin account with only the chosen libraries, plus Seerr limits', async () => {
  // Seerr imports users by asking Jellyfin; make the fake Seerr see the fake Jellyfin's users.
  await fetch(`http://127.0.0.1:${up.port}/api/v1/user?take=1`, { headers: { 'X-Api-Key': 'seerr-key' } });
  Object.defineProperty(up.state.seerr, 'jellyfinUsers', {
    get: () => [...jfAdmin.state.users.entries()].map(([Id, u]) => ({ Id, Name: u.Name })),
    configurable: true,
  });
  const res = await signUp(invite.code, 'auntsue', 'correct horse');
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.name, 'auntsue');

  const user = [...jfAdmin.state.users.values()].find((u) => u.Name === 'auntsue');
  assert.ok(user, 'Jellyfin user created');
  assert.equal(user.Policy.EnableAllFolders, false);
  assert.deepEqual(user.Policy.EnabledFolders.map((id) => id.replace(/-/g, '').toLowerCase()), [invite.libraryId.replace(/-/g, '').toLowerCase()]);
  assert.equal(user.Policy.IsAdministrator, false);
  assert.equal(user.Policy.EnableMediaPlayback, true);

  const jfId = [...jfAdmin.state.users.entries()].find(([, u]) => u.Name === 'auntsue')[0];
  const seerrUser = up.state.seerr.users.find((u) => String(u.jellyfinUserId).toLowerCase() === jfId);
  assert.ok(seerrUser, 'imported into Seerr');
  assert.deepEqual(
    [seerrUser.movieQuotaLimit, seerrUser.movieQuotaDays, seerrUser.tvQuotaLimit, seerrUser.tvQuotaDays],
    [3, 7, 10, 30],
  );

  const accounts = await api('/api/accounts');
  const acct = accounts.body.accounts.find((a) => a.name === 'auntsue');
  assert.ok(acct);
  assert.equal(acct.musicWeeklyLimit, 10);
  const days = (Date.parse(acct.expiresAt) - Date.now()) / 86_400_000;
  assert.ok(days > 29 && days <= 30, `expires in ${days} days`);
});

test('the link only works once', async () => {
  const again = await signUp(invite.code, 'someoneelse', 'correct horse');
  assert.equal(again.status, 410);
  assert.equal((await fetch(`${base}/invite/${invite.code}`)).status, 410);
  const list = await api('/api/invites');
  const row = list.body.invites.find((i) => i.code === invite.code);
  assert.equal(row.status, 'used');
  assert.equal(row.usedByName, 'auntsue');
});

test('"No limit" really means unlimited in Seerr (0), not Seerr\'s global default', async () => {
  const res = await api('/api/invites', { method: 'POST', body: { libraryIds: [invite.libraryId], movieLimit: 0, tvLimit: 0 } });
  assert.equal(res.status, 201, res.text);
  assert.equal((await signUp(res.body.invite.code, 'unlimited1', 'correct horse')).status, 200);
  const jfId = [...jfAdmin.state.users.entries()].find(([, u]) => u.Name === 'unlimited1')[0];
  const seerrUser = up.state.seerr.users.find((u) => String(u.jellyfinUserId).toLowerCase() === jfId);
  assert.equal(seerrUser.movieQuotaLimit, 0);
  assert.equal(seerrUser.tvQuotaLimit, 0);
});

test('a limit without days (or days without a limit) is refused', async () => {
  assert.equal((await api('/api/invites', { method: 'POST', body: { libraryIds: [invite.libraryId], movieLimit: 3 } })).status, 400);
  assert.equal((await api('/api/invites', { method: 'POST', body: { libraryIds: [invite.libraryId], tvDays: 7 } })).status, 400);
});

test('if Seerr fails at sign-up, the account still works and admins see it is not linked yet', async () => {
  const res = await api('/api/invites', { method: 'POST', body: { libraryIds: [invite.libraryId], movieLimit: 3, movieDays: 7 } });
  const getter = Object.getOwnPropertyDescriptor(up.state.seerr, 'jellyfinUsers');
  Object.defineProperty(up.state.seerr, 'jellyfinUsers', { get: () => [], configurable: true });
  try {
    const signed = await signUp(res.body.invite.code, 'seerrdown', 'correct horse');
    assert.equal(signed.status, 200, signed.text);
  } finally {
    Object.defineProperty(up.state.seerr, 'jellyfinUsers', { ...getter, configurable: true });
  }
  const acct = (await api('/api/accounts')).body.accounts.find((a) => a.name === 'seerrdown');
  assert.equal(acct.seerrLinked, false);
  assert.ok(acct.seerrWarning, 'the reason is kept for the admin');
});

test('an unused invite can be cancelled', async () => {
  const res = await api('/api/invites', { method: 'POST', body: { libraryIds: [invite.libraryId] } });
  const code = res.body.invite.code;
  assert.equal((await api(`/api/invites/${code}`, { method: 'DELETE' })).status, 204);
  assert.equal((await signUp(code, 'latecomer', 'correct horse')).status, 410);
});

test('an expired account is turned off, not deleted, and extending turns it back on', async () => {
  const db = new DatabaseSync(join(dataDir, 'twuanflix.db'));
  const acct = (await api('/api/accounts')).body.accounts.find((a) => a.name === 'auntsue');
  db.prepare("UPDATE accounts SET expires_at = '2000-01-01T00:00:00.000Z' WHERE user_id = ?").run(acct.userId);
  await sleep(800);
  const user = [...jfAdmin.state.users.values()].find((u) => u.Name === 'auntsue');
  assert.ok(user, 'still exists');
  assert.equal(user.Policy.IsDisabled, true);
  assert.equal((await api('/api/accounts')).body.accounts.find((a) => a.name === 'auntsue').disabled, true);

  const ext = await api(`/api/accounts/${acct.userId}/extend`, { method: 'POST', body: { days: 30 } });
  assert.equal(ext.status, 200);
  assert.equal(ext.body.account.disabled, false);
  assert.equal(user.Policy.IsDisabled, false);
  db.close();
});

test('the weekly album limit: albums count 1, whole artists count each album, and it says what is left', async () => {
  // Give the test user "Kid" (bbbb2222) a limit of 1 album a week.
  const db = new DatabaseSync(join(dataDir, 'twuanflix.db'));
  db.prepare("INSERT INTO accounts (user_id, name, music_weekly_limit) VALUES ('bbbb2222', 'Kid', 1)").run();
  db.close();
  let limits = await api('/api/me/limits', { headers: KID });
  assert.deepEqual({ limit: limits.body.music.limit, used: limits.body.music.used, remaining: limits.body.music.remaining }, { limit: 1, used: 0, remaining: 1 });

  // Radiohead has 2 studio albums (live albums and singles don't count): more than the 1 left.
  const artist = await api('/api/requests/music', { method: 'POST', headers: KID, body: { kind: 'artist', foreignId: 'a74b1b7f-71a5-4011-9441-d0b5e4122711', title: 'Radiohead', artistName: 'Radiohead' } });
  assert.equal(artist.status, 429, artist.text);
  assert.match(artist.body.error, /This artist has 2 albums.*albums one at a time/);

  const a1 = await api('/api/requests/music', { method: 'POST', headers: KID, body: { kind: 'album', foreignId: '0b6b4ba0-d36f-47bd-b4ea-6a5b91842d29', title: 'OK Computer', artistName: 'Radiohead' } });
  assert.ok([200, 201].includes(a1.status), a1.text);
  const a2 = await api('/api/requests/music', { method: 'POST', headers: KID, body: { kind: 'album', foreignId: '33333333-3333-4333-8333-000000000001', title: 'A Moon Shaped Pool', artistName: 'Radiohead' } });
  assert.equal(a2.status, 429);
  assert.match(a2.body.error, /used all 1/);

  limits = await api('/api/me/limits', { headers: KID });
  assert.equal(limits.body.music.remaining, 0);
  // Admins are never limited.
  assert.equal((await api('/api/me/limits')).body.music.limit, undefined);
});

test('the sign-up form can\'t be hammered: too many tries from one address are refused', async () => {
  let last;
  for (let i = 0; i < 31; i++) last = await signUp('no-such-code', 'whoever', 'correct horse');
  assert.equal(last.status, 429);
  assert.match(last.body.error, /Too many tries/);
});
