// Invite support in the Seerr client: import a Jellyfin user, set their request limits, read usage.
// Calls server/src/seerr.ts directly against the mock Seerr (seerrUsersSim in mock-upstreams.mjs,
// modelled on Seerr v3.5.1). Run with: npm test
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { register } from 'tsx/esm/api';
import { startMockUpstreams } from './mock-upstreams.mjs';

let up, seerr, http;
const COUSIN = 'd00dfeed-d00d-feed-d00d-feedd00dfeed'; // in Jellyfin, not yet in Seerr (dashed on purpose)
const GRANDMA = 'c0ffee00c0ffee00c0ffee00c0ffee00'; // already imported as Seerr user 8

const seerrCalls = (path, method) => up.calls.filter((c) => c.path === path && (!method || c.method === method));

before(async () => {
  up = await startMockUpstreams();
  const url = `http://127.0.0.1:${up.port}`;
  Object.assign(process.env, { JELLYFIN_URL: url, SEERR_URL: url, SEERR_API_KEY: 'seerr-key' });
  register();
  seerr = await import('../src/seerr.ts');
  http = await import('../src/http.ts');
});

after(() => up?.close());

test('importJellyfinUser imports a new Jellyfin user and returns the new Seerr id', async () => {
  const cousins = () => up.state.seerr.users.filter((u) => u.jellyfinUsername === 'Cousin').length;
  const { seerrUserId } = await seerr.importJellyfinUser(COUSIN);
  assert.equal(typeof seerrUserId, 'number');
  const created = up.state.seerr.users.find((u) => u.id === seerrUserId);
  assert.equal(created.jellyfinUsername, 'Cousin');
  assert.equal(cousins(), 1);
  // Permissions come from Seerr's Default Permissions; Twuanflix doesn't send any.
  const call = seerrCalls('/api/v1/user/import-from-jellyfin', 'POST').at(-1);
  assert.deepEqual(call.body, { jellyfinUserIds: ['d00dfeedd00dfeedd00dfeedd00dfeed'] });
  assert.equal(call.headers['x-api-key'], 'seerr-key');
  assert.equal(call.headers['x-api-user'], undefined, 'acts as the Seerr admin');

  // Running it again (e.g. a retried invite) finds the same user instead of failing or duplicating.
  assert.deepEqual(await seerr.importJellyfinUser(COUSIN), { seerrUserId });
  assert.equal(cousins(), 1);
});

test('importJellyfinUser returns the existing Seerr user when already imported', async () => {
  const listCalls = seerrCalls('/api/v1/user', 'GET').length;
  // Uppercase with dashes still matches Seerr's stored form.
  const res = await seerr.importJellyfinUser('C0FFEE00-C0FF-EE00-C0FF-EE00C0FFEE00');
  assert.deepEqual(res, { seerrUserId: 8 });
  assert.ok(seerrCalls('/api/v1/user', 'GET').length > listCalls, 'looked the user up after an empty import reply');
});

test('importJellyfinUser rejects something that is not a Jellyfin id', async () => {
  await assert.rejects(seerr.importJellyfinUser('kid'), (err) => err.statusCode === 400);
});

test('setUserQuotas changes only the quota fields and keeps other settings', async () => {
  await seerr.setUserQuotas(8, { movieLimit: 5, movieDays: 7, tvLimit: 2 });
  const user = up.state.seerr.users.find((u) => u.id === 8);
  assert.equal(user.movieQuotaLimit, 5);
  assert.equal(user.movieQuotaDays, 7);
  assert.equal(user.tvQuotaLimit, 2);
  assert.equal(user.tvQuotaDays, null, 'undefined is sent as null, i.e. use the global default');
  assert.deepEqual(user.settings, {
    locale: 'nl', discoverRegion: 'NL', streamingRegion: 'NL', originalLanguage: 'nl',
    watchlistSyncMovies: true, watchlistSyncTv: false,
  });
  assert.equal(user.email, 'grandma@example.com');
  const post = seerrCalls('/api/v1/user/8/settings/main', 'POST').at(-1);
  assert.equal(post.headers['x-api-user'], undefined);
  assert.ok(!('globalMovieQuotaLimit' in post.body), 'global defaults are not sent back');
  assert.equal(post.body.tvQuotaDays, null);

  // All undefined: back to Seerr's global defaults.
  await seerr.setUserQuotas(8, {});
  assert.equal(user.movieQuotaLimit, null);
  assert.equal(user.movieQuotaDays, null);
  assert.equal(user.settings.locale, 'nl');
});

test('setUserQuotas works on a freshly imported user and rejects bad numbers', async () => {
  const { seerrUserId } = await seerr.importJellyfinUser(COUSIN);
  await seerr.setUserQuotas(seerrUserId, { movieLimit: 10, movieDays: 30, tvLimit: 3, tvDays: 30 });
  const status = await seerr.userQuotaStatus(seerrUserId);
  assert.deepEqual(status.movie, { limit: 10, days: 30, used: 0, remaining: 10 });
  assert.deepEqual(status.tv, { limit: 3, days: 30, used: 0, remaining: 3 });
  await assert.rejects(seerr.setUserQuotas(seerrUserId, { movieLimit: -1 }), (err) => err.statusCode === 400);
  await assert.rejects(seerr.setUserQuotas(seerrUserId, { tvDays: 1.5 }), (err) => err.statusCode === 400);
});

test('setUserQuotas reports when Seerr silently ignores the change', async () => {
  // User 9 has Manage Users: Seerr accepts the POST but keeps their quotas unchanged.
  await assert.rejects(seerr.setUserQuotas(9, { movieLimit: 1 }), (err) => {
    assert.equal(err.statusCode, 409);
    assert.match(err.message, /didn't save/);
    return true;
  });
});

test('userQuotaStatus maps Seerr quota usage', async () => {
  await seerr.setUserQuotas(8, { movieLimit: 3, movieDays: 30 });
  const status = await seerr.userQuotaStatus(8);
  // Movie: own override. TV: none, so Seerr's global default (5 seasons per 14 days in the mock).
  assert.deepEqual(status, {
    movie: { limit: 3, days: 30, used: 2, remaining: 1 },
    tv: { limit: 5, days: 14, used: 4, remaining: 1 },
  });
  // Manage Users bypasses quotas: Seerr reports limit 0, which means unlimited.
  const uncle = await seerr.userQuotaStatus(9);
  assert.deepEqual(uncle.movie, { days: 7, used: 0 });
  assert.equal(uncle.movie.limit, undefined);
  assert.equal(uncle.movie.remaining, undefined);
});

test('Seerr errors become clear errors', async () => {
  // In the Jellyfin id format but unknown to Seerr's Jellyfin: Seerr fails with a raw 500.
  await assert.rejects(seerr.importJellyfinUser('ffffffffffffffffffffffffffffffff'), (err) => {
    assert.ok(err instanceof http.UpstreamError);
    assert.equal(err.status, 500);
    assert.match(err.message, /^Couldn't add this account to Jellyseerr: SQLITE_CONSTRAINT/);
    return true;
  });
  await assert.rejects(seerr.userQuotaStatus(4242), (err) => {
    assert.ok(err instanceof http.UpstreamError);
    assert.equal(err.status, 404);
    assert.equal(err.message, "Couldn't read this account's request limits from Jellyseerr: User not found.");
    return true;
  });
  await assert.rejects(seerr.setUserQuotas(4242, { movieLimit: 1 }), (err) => {
    assert.equal(err.status, 404);
    assert.match(err.message, /^Couldn't set this account's request limits in Jellyseerr: User not found\./);
    return true;
  });
});

// ---- findSeerrUserId: look-up only, by Jellyfin id ----

test('findSeerrUserId finds a Seerr user by Jellyfin id, in any case or dash form', async () => {
  assert.equal(await seerr.findSeerrUserId({ id: 'C0FFEE00-C0FF-EE00-C0FF-EE00C0FFEE00', name: 'Grandma' }), 8);
  // Seerr stored "BBBB2222"; normalized it matches.
  assert.equal(await seerr.findSeerrUserId({ id: 'bbbb2222', name: 'Kid' }), 7);
});

test('findSeerrUserId returns undefined for someone not in Seerr, and never imports them', async () => {
  const imports = seerrCalls('/api/v1/user/import-from-jellyfin', 'POST').length;
  const users = up.state.seerr.users.length;
  const lists = seerrCalls('/api/v1/user', 'GET').length;
  assert.equal(await seerr.findSeerrUserId({ id: 'abcabcabcabcabcabcabcabcabcab999', name: 'Stranger' }), undefined);
  assert.equal(seerrCalls('/api/v1/user/import-from-jellyfin', 'POST').length, imports, 'no import');
  assert.equal(up.state.seerr.users.length, users);
  assert.ok(seerrCalls('/api/v1/user', 'GET').length > lists, 'reloaded the user list on a miss');
});

test('findSeerrUserId never matches by name', async () => {
  // Same name as an existing Seerr user, different Jellyfin id.
  const other = { id: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', name: 'Grandma' };
  assert.equal(await seerr.findSeerrUserId(other), undefined);
  // Even after the request flow mapped this id to "kid" by username, the lookup stays id-only.
  const kidByName = { id: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeee1', name: 'kid' };
  await seerr.myVideoRequests(kidByName);
  assert.equal(await seerr.findSeerrUserId(kidByName), undefined);
});

test('findSeerrUserId sees a user imported after an earlier miss', async () => {
  const jf = { id: 'aaaa0000aaaa0000aaaa0000aaaa0001', name: 'Latecomer' };
  assert.equal(await seerr.findSeerrUserId(jf), undefined);
  up.state.seerr.users.push({ id: 99, jellyfinUserId: jf.id, jellyfinUsername: 'Latecomer', permissions: 32, settings: {} });
  assert.equal(await seerr.findSeerrUserId(jf), 99);
});
