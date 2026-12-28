// Jellyfin admin client (server/src/jellyfinAdmin.ts) against a fake Jellyfin admin API.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { after, before, beforeEach, test } from 'node:test';
import { startMockJellyfinAdmin } from './mock-jellyfin-admin.mjs';

const run = promisify(execFile);
const serverDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const API_KEY = 'adminkey0123456789abcdef01234567';
let jf;

async function call(fn, ...args) {
  const { stdout } = await run(process.execPath, ['--import', 'tsx', 'test/jellyfin-admin-driver.mjs', fn, JSON.stringify(args)], {
    cwd: serverDir,
    env: { ...process.env, JELLYFIN_URL: `http://127.0.0.1:${jf.port}`, JELLYFIN_ADMIN_API_KEY: API_KEY },
  });
  return { ...JSON.parse(stdout), stdout };
}
const userByName = (name) => [...jf.state.users.entries()].find(([, u]) => u.Name === name);

before(async () => { jf = await startMockJellyfinAdmin({ apiKey: API_KEY }); });
after(() => jf.close());
beforeEach(() => {
  jf.calls.length = 0; jf.state.failPolicy = false; jf.state.failDelete = false;
  jf.state.scans = 0; jf.state.mediaUpdates.length = 0; jf.state.itemRefreshes.length = 0;
});

test('every call uses the MediaBrowser Authorization header with the API key, never the query string', async () => {
  await call('listLibraries');
  assert.ok(jf.calls.length > 0);
  for (const c of jf.calls) {
    assert.equal(c.headers.authorization, `MediaBrowser Token="${API_KEY}"`);
    assert.ok(!c.path.includes(API_KEY));
  }
});

test('lists libraries with normalized ids and collection types', async () => {
  const r = await call('listLibraries');
  assert.equal(r.ok, true);
  assert.deepEqual(r.result, [
    { id: '7e64e319657a9516ec78490da03edccb', name: 'Music', collectionType: 'music' },
    { id: 'f137a2dd21bbc1b99aa5c0f6bf02a805', name: 'Movies', collectionType: 'movies' },
    { id: 'a656b907eb3a73532e40e44b968d0225', name: 'Shows', collectionType: 'tvshows' },
    { id: '3d1f4c8a7b6e5d4c3b2a19087f6e5d4c', name: 'Home videos' },
  ]);
  assert.deepEqual(jf.calls.map((c) => `${c.method} ${c.path}`), ['GET /Library/VirtualFolders']);
});

test('userNameTaken is case-insensitive', async () => {
  assert.equal((await call('userNameTaken', 'mOM')).result, true);
  assert.equal((await call('userNameTaken', 'Nobody')).result, false);
});

test('creates a user limited to the chosen libraries, keeping playback and Jellyfin defaults', async () => {
  // Library ids come in dashed and upper-case: must still match.
  const r = await call('createUser', 'Cousin Ann', 's3cret-pass', ['7E64E319-657A-9516-EC78-490DA03EDCCB']);
  assert.equal(r.ok, true, r.message);
  assert.match(r.result.id, /^[0-9a-f]{32}$/);
  assert.ok(!r.stdout.includes('s3cret-pass'));

  const [id, user] = userByName('Cousin Ann');
  assert.equal(id, r.result.id);
  assert.equal(user.Password, 's3cret-pass');
  const p = user.Policy;
  assert.equal(p.EnableAllFolders, false);
  assert.deepEqual(p.EnabledFolders, ['7e64e319657a9516ec78490da03edccb']);
  assert.equal(p.IsAdministrator, false);
  assert.equal(p.IsDisabled, false);
  assert.equal(p.EnableRemoteControlOfOtherUsers, false);
  assert.equal(p.EnableContentDeletion, false);
  assert.deepEqual(p.EnableContentDeletionFromFolders, []);
  // Defaults the app needs survive the policy write.
  assert.equal(p.EnableMediaPlayback, true);
  assert.equal(p.EnableAudioPlaybackTranscoding, true);
  assert.equal(p.EnablePlaybackRemuxing, true);
  assert.equal(p.EnableRemoteAccess, true);
  assert.equal(p.IsHidden, true);
  // Explicit invited-user settings.
  assert.equal(p.EnableLiveTvManagement, false);
  assert.equal(p.EnableSharedDeviceControl, false);
  assert.equal(p.EnablePublicSharing, false);
  assert.equal(p.EnableContentDownloading, true);
  assert.equal(p.EnableCollectionManagement, false);
  assert.equal(p.EnableSubtitleManagement, false);
  assert.equal(p.EnableLyricManagement, false);
  assert.equal(p.MaxActiveSessions, 0);
  assert.equal(p.LoginAttemptsBeforeLockout, -1, "lockout left at Jellyfin's default");
  assert.equal(p.AuthenticationProviderId, 'Jellyfin.Server.Implementations.Users.DefaultAuthenticationProvider');
  assert.equal(p.PasswordResetProviderId, 'Jellyfin.Server.Implementations.Users.DefaultPasswordResetProvider');

  // Create, then read-modify-write of the full policy.
  assert.deepEqual(jf.calls.map((c) => `${c.method} ${c.path}`).slice(-3), ['POST /Users/New', `GET /Users/${id}`, `POST /Users/${id}/Policy`]);
  const posted = jf.calls.at(-1).body;
  assert.ok(Object.keys(posted).length >= 30, 'posts the full policy, not a partial one');
  const create = jf.calls.find((c) => c.path === '/Users/New');
  assert.deepEqual(create.body, { Name: 'Cousin Ann', Password: 's3cret-pass' });
});

test('rejects a duplicate name (any case) before creating anything', async () => {
  const r = await call('createUser', 'OWNER', 'pw', ['7e64e319657a9516ec78490da03edccb']);
  assert.equal(r.ok, false);
  assert.equal(r.isAdminError, true);
  assert.equal(r.status, 409);
  assert.equal(r.message, 'That username is already taken.');
  assert.ok(!jf.calls.some((c) => c.path === '/Users/New'));
});

test("rejects names Jellyfin wouldn't accept, and unknown or empty library lists", async () => {
  const bad = await call('createUser', 'ann<script>', 'pw', ['7e64e319657a9516ec78490da03edccb']);
  assert.equal(bad.status, 400);
  assert.match(bad.message, /Usernames can use/);
  const none = await call('createUser', 'Ann2', 'pw', []);
  assert.equal(none.status, 400);
  const gone = await call('createUser', 'Ann3', 'pw', ['0123456789abcdef0123456789abcdef']);
  assert.equal(gone.status, 400);
  assert.match(gone.message, /no longer exists/);
  assert.ok(!jf.calls.some((c) => c.path === '/Users/New'));
});

test('rolls back the new user when the policy step fails', async () => {
  jf.state.failPolicy = true;
  const before = jf.state.users.size;
  const r = await call('createUser', 'Uncle Bob', 'hunter22', ['7e64e319657a9516ec78490da03edccb']);
  assert.equal(r.ok, false);
  assert.equal(r.isAdminError, true);
  assert.equal(r.status, 502);
  assert.ok(!r.message.includes('hunter22') && !r.message.includes(API_KEY));
  assert.equal(userByName('Uncle Bob'), undefined, 'half-made account was deleted');
  assert.equal(jf.state.users.size, before);
  assert.equal(jf.calls.at(-1).method, 'DELETE');
});

test('says so plainly when rollback also fails', async () => {
  jf.state.failPolicy = true;
  jf.state.failDelete = true;
  const r = await call('createUser', 'Stuck User', 'pw123456', ['7e64e319657a9516ec78490da03edccb']);
  assert.equal(r.ok, false);
  assert.match(r.message, /Delete or fix it in the Jellyfin dashboard/);
  assert.equal(r.orphanedUserName, 'Stuck User');
  jf.state.users.delete(userByName('Stuck User')[0]);
});

test('disabling changes only IsDisabled, and re-enabling restores it', async () => {
  const id = jf.ids.momId;
  const beforePolicy = structuredClone(jf.state.users.get(id).Policy);
  const r = await call('setUserDisabled', id, true);
  assert.equal(r.ok, true, r.message);
  const after1 = jf.state.users.get(id).Policy;
  assert.deepEqual(after1, { ...beforePolicy, IsDisabled: true });
  assert.equal(after1.LoginAttemptsBeforeLockout, 5);

  // Dashed upper-case id works too.
  const dashed = id.toUpperCase().replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
  assert.equal((await call('setUserDisabled', dashed, false)).ok, true);
  assert.deepEqual(jf.state.users.get(id).Policy, beforePolicy);
});

test('re-enabling a locked-out user resets the failed-login count; disabling leaves it alone', async () => {
  const id = jf.ids.momId;
  const user = jf.state.users.get(id);
  const original = structuredClone(user.Policy);
  // What AuthenticateUser leaves behind after 5 bad passwords with LoginAttemptsBeforeLockout = 5.
  user.Policy = { ...user.Policy, IsDisabled: true, InvalidLoginAttemptCount: 5 };
  assert.equal((await call('setUserDisabled', id, false)).ok, true);
  assert.equal(user.Policy.IsDisabled, false);
  assert.equal(user.Policy.InvalidLoginAttemptCount, 0);
  assert.equal(user.Policy.LoginAttemptsBeforeLockout, 5);

  user.Policy = { ...user.Policy, InvalidLoginAttemptCount: 2 };
  assert.equal((await call('setUserDisabled', id, true)).ok, true);
  assert.equal(user.Policy.InvalidLoginAttemptCount, 2);
  user.Policy = original;
});

test('setUserDisabled: unknown user is 404, admins cannot be disabled, bad key is reported plainly', async () => {
  const missing = await call('setUserDisabled', 'ffffffffffffffffffffffffffffffff', true);
  assert.equal(missing.status, 404);
  const admin = await call('setUserDisabled', jf.ids.ownerId, true);
  assert.equal(admin.status, 409);
  assert.equal(jf.state.users.get(jf.ids.ownerId).Policy.IsDisabled, false);

  const { stdout } = await run(process.execPath, ['--import', 'tsx', 'test/jellyfin-admin-driver.mjs', 'listLibraries', '[]'], {
    cwd: serverDir, env: { ...process.env, JELLYFIN_URL: `http://127.0.0.1:${jf.port}`, JELLYFIN_ADMIN_API_KEY: 'wrong' },
  });
  const bad = JSON.parse(stdout);
  assert.equal(bad.status, 502);
  assert.match(bad.message, /refused the admin API key/);
  assert.ok(!bad.message.includes('wrong'));
});

test('without an API key every call fails with 503', async () => {
  const { stdout } = await run(process.execPath, ['--import', 'tsx', 'test/jellyfin-admin-driver.mjs', 'listLibraries', '[]'], {
    cwd: serverDir, env: { ...process.env, JELLYFIN_URL: `http://127.0.0.1:${jf.port}`, JELLYFIN_ADMIN_API_KEY: '' },
  });
  assert.equal(JSON.parse(stdout).status, 503);
});

test('refreshLibrary starts a scan with POST /Library/Refresh and the API key header', async () => {
  const r = await call('refreshLibrary');
  assert.equal(r.ok, true, r.message);
  assert.equal(r.result, null);
  assert.equal(jf.state.scans, 1);
  assert.deepEqual(jf.calls.map((c) => `${c.method} ${c.path}`), ['POST /Library/Refresh']);
  assert.equal(jf.calls[0].headers.authorization, `MediaBrowser Token="${API_KEY}"`);
  assert.equal(jf.calls[0].body, undefined);
});

test('notifyPathsChanged posts the paths in Jellyfin\'s MediaUpdateInfoDto shape', async () => {
  const r = await call('notifyPathsChanged', ['/music/New Artist/New Album/', '/music/New Artist/New Album', '/music/Other/X']);
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(jf.state.mediaUpdates, [{ Updates: [
    { Path: '/music/New Artist/New Album', UpdateType: 'Modified' },
    { Path: '/music/Other/X', UpdateType: 'Modified' },
  ] }]);
});

test('notifyPathsChanged rejects empty lists and relative paths without calling Jellyfin', async () => {
  for (const bad of [[], ['music/Album'], [''], [42]]) {
    const r = await call('notifyPathsChanged', bad);
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.equal(r.isAdminError, true);
  }
  assert.equal(jf.calls.length, 0);
});

test('refreshAlbumTags replaces metadata for known albums and notifies Jellyfin about new folders', async () => {
  const r = await call('refreshAlbumTags', [
    '/music/Miles Davis/Kind of Blue/', // trailing slash
    '/music/The Smashing Pumpkins/Mellon Collie/CD2', // disc subfolder -> the album
    '/music/Miles Davis/Kind of Blue', // duplicate
    '/music/Brand New/Debut', // not in Jellyfin yet
  ]);
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(r.result.refreshed, [
    { path: '/music/Miles Davis/Kind of Blue', id: '0b1e5c7d2a3f4e5d6c7b8a9f0e1d2c3b' },
    { path: '/music/The Smashing Pumpkins/Mellon Collie', id: '2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f70' },
  ]);
  assert.deepEqual(r.result.notFound, ['/music/Brand New/Debut']);

  assert.equal(jf.calls.filter((c) => c.method === 'GET').length, 1, 'one album lookup for the whole batch');
  for (const rf of jf.state.itemRefreshes) {
    assert.deepEqual(rf.query, {
      metadatarefreshmode: 'FullRefresh', imagerefreshmode: 'Default', replaceallmetadata: 'true', replaceallimages: 'false',
    });
  }
  assert.deepEqual(jf.state.itemRefreshes.map((x) => x.id), ['0b1e5c7d2a3f4e5d6c7b8a9f0e1d2c3b', '2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f70']);
  assert.deepEqual(jf.state.mediaUpdates, [{ Updates: [{ Path: '/music/Brand New/Debut', UpdateType: 'Modified' }] }]);
  assert.equal(jf.state.scans, 0, 'no full scan');
  for (const c of jf.calls) assert.equal(c.headers.authorization, `MediaBrowser Token="${API_KEY}"`);
});

test('refreshAlbumTags: an artist folder matches all of its albums; nothing known means notify only', async () => {
  const r = await call('refreshAlbumTags', ['/music/The Beatles']);
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(r.result.refreshed.map((a) => a.path).sort(), ['/music/The Beatles/Abbey Road', '/music/The Beatles/Revolver']);
  assert.deepEqual(r.result.notFound, []);
  assert.equal(jf.state.mediaUpdates.length, 0);

  jf.state.itemRefreshes.length = 0;
  const none = await call('refreshAlbumTags', ['/music/The Beatles Tribute/Album']); // prefix of a real folder name, not a subfolder
  assert.deepEqual(none.result, { refreshed: [], notFound: ['/music/The Beatles Tribute/Album'] });
  assert.equal(jf.state.itemRefreshes.length, 0);
});

test('refreshAlbumTags looks albums up with one recursive /Items query, without userId or the key in the URL', async () => {
  await call('refreshAlbumTags', ['/music/Miles Davis/Kind of Blue']);
  const lookup = jf.calls.find((c) => c.method === 'GET');
  assert.equal(lookup.path, '/Items');
  const q = Object.fromEntries(new URLSearchParams(lookup.search));
  assert.deepEqual(q, {
    Recursive: 'true', IncludeItemTypes: 'MusicAlbum', Fields: 'Path',
    EnableImages: 'false', EnableUserData: 'false', EnableTotalRecordCount: 'false',
  });
  assert.ok(!jf.calls.some((c) => `${c.path}${c.search}`.includes(API_KEY)));
});

test('rescans with a bad key are reported plainly, without the key', async () => {
  for (const fn of ['refreshLibrary', 'refreshAlbumTags']) {
    const args = fn === 'refreshLibrary' ? [] : [['/music/Miles Davis/Kind of Blue']];
    const { stdout } = await run(process.execPath, ['--import', 'tsx', 'test/jellyfin-admin-driver.mjs', fn, JSON.stringify(args)], {
      cwd: serverDir, env: { ...process.env, JELLYFIN_URL: `http://127.0.0.1:${jf.port}`, JELLYFIN_ADMIN_API_KEY: 'wrong-key-123' },
    });
    const bad = JSON.parse(stdout);
    assert.equal(bad.status, 502);
    assert.match(bad.message, /refused the admin API key/);
    assert.ok(!stdout.includes('wrong-key-123'));
  }
  assert.equal(jf.state.scans, 0);
});
