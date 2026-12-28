// Sound analysis: the beets LXC uploads how songs sound; the server orders songs so neighbours sound
// alike (for mixes, the DJ and the app's Shuffle buttons).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { startMockUpstreams } from './mock-upstreams.mjs';
import { freePort } from './free-port.mjs';

const TOKEN = 's'.repeat(40);
let up, server, base;

// Two kinds of song: calm (quiet, dark, sparse) and loud (bright, busy, noisy), 4 artists each.
function sound(kind, i) {
  const calm = kind === 'calm';
  const j = (i % 5) * 0.01; // small differences within a kind
  return {
    bpm: calm ? 80 + i : 170 + i, beatConfidence: 1, danceability: calm ? 0.9 + j : 1.6 + j,
    loudness: calm ? -30 + j : -12 + j, dynamicComplexity: calm ? 6 : 2, onsetRate: calm ? 0.8 + j : 4.5 + j,
    energy: calm ? 0.02 : 0.2, brightness: calm ? 600 : 3200, noisiness: calm ? 0.02 : 0.4, zcr: calm ? 0.03 : 0.2,
    mfcc: Array.from({ length: 12 }, (_, k) => (calm ? -5 : 5) + k * 0.1 + j),
  };
}
const songs = [];
for (const [kind, artists] of [['calm', ['Lofi A', 'Lofi B', 'Ambient C', 'Piano D']], ['loud', ['Thrash E', 'Thrash F', 'Punk G', 'Metal H']]]) {
  for (const artist of artists) {
    for (let i = 0; i < 5; i++) {
      songs.push({ id: `${artist.replace(/\W/g, '')}${i}`, kind, title: `${artist} song ${i}`, album: `${artist} LP`, albumArtist: artist, artist });
    }
  }
}
const upload = (body, token = TOKEN) =>
  fetch(base + '/hooks/analysis', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
const order = async (tracks, heard, first) => {
  const res = await fetch(base + '/api/sound/order', {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: 'Bearer kidtok' },
    body: JSON.stringify({ tracks, heard, first }),
  });
  return { status: res.status, body: await res.json() };
};
const asTrack = ({ id, title, album, albumArtist, artist }) => ({ id, title, album, albumArtist, artist });
const shuffled = (a) => [...a].sort(() => Math.random() - 0.5);

before(async () => {
  up = await startMockUpstreams();
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    env: {
      ...process.env,
      PORT: String(port),
      JELLYFIN_URL: `http://127.0.0.1:${up.port}`,
      LIBRARIAN_TOKEN: TOKEN,
      DATA_DIR: mkdtempSync(join(tmpdir(), 'twuanflix-sound-')),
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

test('before anything is analysed, the app is told to use its own shuffle', async () => {
  const r = await order(songs.map(asTrack));
  assert.equal(r.status, 200);
  assert.equal(r.body.order, null);
});

test('uploads need the shared secret, and a bad body is refused', async () => {
  const one = { songs: [{ path: 'x/y.flac', title: 't', ...sound('calm', 0) }] };
  assert.equal((await upload(one, '')).status, 401);
  assert.equal((await upload(one, 'w'.repeat(40))).status, 401);
  assert.equal((await upload({ songs: [{ path: 'x', bpm: 'fast' }] })).status, 400);
});

test('analysed songs are stored (re-sending a file replaces it)', async () => {
  const body = { songs: songs.map((s, i) => ({ path: `${s.albumArtist}/${s.album}/${i}.flac`, title: s.title, album: s.album, albumArtist: s.albumArtist, artist: s.artist, ...sound(s.kind, i) })) };
  const res = await upload(body);
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), { received: 40, total: 40 });
  const again = await upload({ songs: body.songs.slice(0, 5) });
  assert.equal((await again.json()).total, 40);
});

test('the order keeps calm and loud songs together, unlike a plain shuffle, and stays random', async () => {
  const kindOf = new Map(songs.map((s) => [s.id, s.kind]));
  const switches = (ids) => ids.slice(1).filter((id, i) => kindOf.get(id) !== kindOf.get(ids[i])).length;
  let smooth = 0;
  let plain = 0;
  const firsts = new Set();
  let backToBack = 0;
  for (let run = 0; run < 10; run++) {
    const r = await order(shuffled(songs).map(asTrack));
    const ids = r.body.order;
    assert.equal(ids.length, songs.length);
    assert.equal(new Set(ids).size, songs.length, 'every song once');
    const artistOf = new Map(songs.map((s) => [s.id, s.artist]));
    backToBack += ids.slice(1).filter((id, i) => artistOf.get(id) === artistOf.get(ids[i])).length;
    smooth += switches(ids);
    plain += switches(shuffled(songs).map((s) => s.id));
    firsts.add(ids[0]);
  }
  // The order is random on purpose, so allow some spread: a plain shuffle switches about 20 times.
  assert.ok(smooth / 10 <= 6, `smooth order switched between calm and loud ${smooth / 10} times on average`);
  assert.ok(plain / 10 >= 12, `a plain shuffle switches about 20 times (got ${plain / 10})`);
  assert.ok(firsts.size >= 5, 'different every time');
  assert.equal(backToBack, 0, `same artist twice in a row ${backToBack} times in 10 orders`);
});

test('recently heard songs go last', async () => {
  const heard = songs.slice(0, 6).map((s) => s.id);
  const r = await order(shuffled(songs).map(asTrack), heard);
  assert.deepEqual(new Set(r.body.order.slice(-6)), new Set(heard));
});

test('songs are matched by tags even when album details differ (artist + title)', async () => {
  const loose = songs.map((s) => ({ ...asTrack(s), album: 'Some Compilation', albumArtist: 'Various Artists' }));
  const r = await order(loose);
  assert.ok(Array.isArray(r.body.order), 'matched by artist and title');
  assert.equal(r.body.analysed, songs.length);
});

test('the order can start with a chosen song', async () => {
  for (let i = 0; i < 5; i++) {
    const pick = songs[Math.floor(Math.random() * songs.length)];
    const r = await order(shuffled(songs).map(asTrack), [], pick.id);
    assert.equal(r.body.order[0], pick.id);
  }
});
