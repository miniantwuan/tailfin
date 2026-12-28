// Last.fm without Pro (since 2026-12-01 every read answers error 33 "Pro Required"): the server stops
// asking for a while instead of waiting on a request per artist in every set.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { register } from 'tsx/esm/api';

register();
let calls = 0;
const lastfm = createServer((req, res) => {
  calls++;
  res.writeHead(403, /* as the live service answers, 2026-12-18 */ { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 33, message: 'Pro Required - The owner of this API key must have an active Pro subscription to call this method' }));
});
let lf;
before(async () => {
  await new Promise((r) => lastfm.listen(0, '127.0.0.1', r));
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'twuanflix-lastfm-'));
  process.env.LASTFM_API_KEY = 'lfm-key';
  process.env.LASTFM_URL = `http://127.0.0.1:${lastfm.address().port}`;
  process.env.JELLYFIN_URL ??= 'http://127.0.0.1:1';
  lf = await import('../src/lastfm.ts');
});
after(() => lastfm.close());

test('Pro Required: one request, then Last.fm is left alone and every lookup answers empty at once', async () => {
  assert.equal(lf.lastfmUsable(), true);
  assert.deepEqual(await lf.similarArtists('Metal 01'), []);
  assert.equal(calls, 1);
  assert.equal(lf.lastfmUsable(), false);
  const t = Date.now();
  assert.deepEqual(await lf.similarArtists('Metal 02'), []);
  assert.deepEqual(await lf.artistTags('Key Glock'), []);
  assert.deepEqual(await lf.similarTracks('Metal 01', 'Song'), []);
  assert.equal(calls, 1, 'no more requests while paused');
  assert.ok(Date.now() - t < 200, 'no waiting');
  assert.equal(lf.cachedArtistTags('Key Glock'), undefined, 'a refusal is not cached as "no tags"');
});
