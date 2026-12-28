// MusicBrainz often answers 503 "currently busy" (a third of lookups on 2026-12-18): a lookup asks again
// before giving up, and a MusicBrainz that stays busy isn't remembered as "no genres".
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { register } from 'tsx/esm/api';

register();
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const asks = { [A]: 0, [B]: 0 };
const mb = createServer((req, res) => {
  const id = req.url.match(/artist\/([0-9a-f-]+)/)[1];
  const busy = id === B || asks[id] === 0;
  asks[id]++;
  res.writeHead(busy ? 503 : 200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(busy ? { error: 'The MusicBrainz web server is currently busy. Please try again later.' } : { id, genres: [{ name: 'hip hop', count: 3 }] }));
});
let gl;
before(async () => {
  await new Promise((r) => mb.listen(0, '127.0.0.1', r));
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'twuanflix-mb-'));
  process.env.MUSICBRAINZ_URL = `http://127.0.0.1:${mb.address().port}`;
  process.env.MUSICBRAINZ_BUSY_WAITS_MS = '10,10';
  process.env.LASTFM_API_KEY = '';
  process.env.JELLYFIN_URL ??= 'http://127.0.0.1:1';
  gl = await import('../src/genreLookup.ts');
});
after(() => mb.close());

test('busy once: asked again, and the genres come through', async () => {
  assert.deepEqual(await gl.onlineGenres({ Name: 'Key Glock', mbid: A }), ['hip hop']);
  assert.equal(asks[A], 2);
});

test('busy every time: gives up after three asks, not cached, not asked again right away', async () => {
  assert.deepEqual(await gl.onlineGenres({ Name: 'Yung Gravy', mbid: B }), []);
  assert.equal(asks[B], 3);
  assert.equal(gl.cachedOnlineGenres({ Name: 'Yung Gravy', mbid: B }), undefined);
  await gl.onlineGenres({ Name: 'Yung Gravy', mbid: B });
  assert.equal(asks[B], 3);
});
