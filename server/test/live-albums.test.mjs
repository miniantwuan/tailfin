// tools/lidarr/live-albums.mjs against a small fake Lidarr. Response shapes follow Lidarr's v1 API
// (Lidarr/Lidarr develop, src/Lidarr.Api.V1: Albums/AlbumResource.cs, Albums/AlbumStatisticsResource.cs,
// Artist/ArtistResource.cs, TrackFiles/TrackFileResource.cs, Profiles/Metadata/MetadataProfileResource.cs).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '../../tools/lidarr/live-albums.mjs');
const KEY = 'secret-lidarr-key-1234';
const MB = 1024 * 1024;

const artist = (id, artistName, metadataProfileId = 1) => ({
  id,
  artistMetadataId: id + 100,
  artistName,
  foreignArtistId: `0000000${id}-0000-4000-8000-000000000000`,
  path: `/music/${artistName}`,
  monitored: true,
  qualityProfileId: 1,
  metadataProfileId,
  statistics: { albumCount: 1, trackFileCount: 10, trackCount: 10, totalTrackCount: 10, sizeOnDisk: 1 },
});

function album(id, artistId, title, secondaryTypes, { files = 10, discs = 1, year = 1999 } = {}) {
  return {
    id,
    title,
    disambiguation: '',
    artistId,
    foreignAlbumId: `1111111${id}-0000-4000-8000-000000000000`,
    monitored: true,
    anyReleaseOk: true,
    profileId: 1,
    albumType: 'Album',
    secondaryTypes, // names, as AlbumResourceMapper maps them
    releaseDate: `${year}-05-01T00:00:00Z`,
    mediumCount: discs,
    media: Array.from({ length: discs }, (_, i) => ({ mediumNumber: i + 1, mediumName: '', mediumFormat: 'CD' })),
    genres: [],
    images: [],
    links: [],
    statistics: { trackFileCount: files, trackCount: 10 * discs, totalTrackCount: 10 * discs, sizeOnDisk: files * 30 * MB },
  };
}

function fixture() {
  return {
    artists: [artist(1, 'Live'), artist(2, 'Hole'), artist(3, 'Pearl Jam'), artist(4, 'Only Live Band', 2), artist(5, 'Various')],
    albums: [
      album(10, 1, 'Throwing Copper', []), // the band "Live", studio album
      album(11, 1, 'Secret Samadhi', ['Studio']),
      album(20, 2, 'Live Through This', []), // "Live" in the title, studio album
      album(30, 3, 'Ten', []),
      album(31, 3, 'Live on Two Legs', ['Live'], { files: 16, discs: 2, year: 1998 }),
      album(32, 3, 'Live at the Garden', ['Live'], { files: 0 }), // no files: not listed
      album(40, 4, 'Alive in Stockholm', ['Live'], { year: 2005 }),
      album(50, 5, 'Unplugged Collection', ['Compilation', 'Live'], { year: 1994 }),
    ],
    profiles: [
      {
        id: 1,
        name: 'Standard',
        primaryAlbumTypes: [{ albumType: { id: 0, name: 'Album' }, allowed: true }],
        secondaryAlbumTypes: [
          { albumType: { id: 0, name: 'Studio' }, allowed: true },
          { albumType: { id: 1, name: 'Compilation' }, allowed: true },
          { albumType: { id: 6, name: 'Live' }, allowed: true },
        ],
        releaseStatuses: [{ releaseStatus: { id: 0, name: 'Official' }, allowed: true }],
      },
      {
        id: 2,
        name: 'Studio only',
        primaryAlbumTypes: [{ albumType: { id: 0, name: 'Album' }, allowed: true }],
        secondaryAlbumTypes: [
          { albumType: { id: 0, name: 'Studio' }, allowed: true },
          { albumType: { id: 6, name: 'Live' }, allowed: false },
        ],
        releaseStatuses: [{ releaseStatus: { id: 0, name: 'Official' }, allowed: true }],
      },
    ],
  };
}

const fakes = [];
after(() => fakes.forEach((f) => f.server.close()));

/** A fake Lidarr v1 API. `failDeleteOf` makes DELETE of that album id answer 500. */
async function startFakeLidarr({ failDeleteOf } = {}) {
  const state = fixture();
  const calls = [];
  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(body === undefined ? '' : JSON.stringify(body));
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), key: req.headers['x-api-key'] });
    if (req.headers['x-api-key'] !== KEY) return json(res, 401, undefined);
    const p = url.pathname;
    let m;
    if (req.method === 'GET' && p === '/api/v1/system/status') return json(res, 200, { appName: 'Lidarr', version: '3.1.0.4875' });
    if (req.method === 'GET' && p === '/api/v1/artist') return json(res, 200, state.artists);
    // GET /album without filters: every album, no embedded artist (MapToResource(albums, false)).
    if (req.method === 'GET' && p === '/api/v1/album') return json(res, 200, state.albums);
    if (req.method === 'GET' && p === '/api/v1/metadataprofile') return json(res, 200, state.profiles);
    if (req.method === 'GET' && p === '/api/v1/trackfile') {
      const ids = url.searchParams.getAll('albumId').map(Number);
      if (!ids.length) return json(res, 400, { message: 'artistId, albumId, trackFileIds or unmapped must be provided' });
      const files = [];
      for (const id of ids) {
        const a = state.albums.find((x) => x.id === id);
        const ar = state.artists.find((x) => x.id === a.artistId);
        for (let i = 0; i < a.statistics.trackFileCount; i++) {
          const disc = a.mediumCount > 1 ? `/CD${(i % a.mediumCount) + 1}` : '';
          files.push({ id: id * 1000 + i, artistId: a.artistId, albumId: id, path: `${ar.path}/${a.title} (${a.releaseDate.slice(0, 4)})${disc}/${String(i + 1).padStart(2, '0')}.flac`, size: 30 * MB });
        }
      }
      return json(res, 200, files);
    }
    if ((m = /^\/api\/v1\/album\/(\d+)$/.exec(p))) {
      const id = Number(m[1]);
      const i = state.albums.findIndex((a) => a.id === id);
      if (i < 0) return json(res, 404, { message: 'NotFound' });
      if (req.method === 'GET') return json(res, 200, { ...state.albums[i], artist: state.artists.find((a) => a.id === state.albums[i].artistId) });
      if (req.method === 'DELETE') {
        if (id === failDeleteOf) return json(res, 500, { message: 'database is locked' });
        state.albums.splice(i, 1);
        return json(res, 200, undefined);
      }
    }
    json(res, 404, { message: 'NotFound' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const fake = { server, state, calls, url: `http://127.0.0.1:${server.address().port}` };
  fakes.push(fake);
  return fake;
}

function envFile(lines) {
  const dir = mkdtempSync(join(tmpdir(), 'live-albums-'));
  const path = join(dir, '.env');
  writeFileSync(path, lines.join('\n'));
  return path;
}

function run(args, { env, input } = {}) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env: { ...process.env, TWUANFLIX_ENV_FILE: env } });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolveRun({ code, out }));
    if (input !== undefined) child.stdin.write(input);
    child.stdin.end();
  });
}

const envFor = (fake, key = KEY) => envFile(['# Twuanflix', 'JELLYFIN_URL=http://jf:8096', `LIDARR_URL="${fake.url}/"`, `LIDARR_API_KEY=${key}`]);
const writes = (fake) => fake.calls.filter((c) => c.method !== 'GET');
const LISTED = ['Live on Two Legs', 'Alive in Stockholm', 'Unplugged Collection'];

test('list mode lists only live albums with files, by release type, and changes nothing', async () => {
  const fake = await startFakeLidarr();
  const { code, out } = await run([], { env: envFor(fake) });
  assert.equal(code, 0, out);
  assert.deepEqual(writes(fake), [], 'list mode must not change anything');
  assert.equal(fake.state.albums.length, 8);

  for (const title of LISTED) assert.match(out, new RegExp(`— ${title} \\(`));
  // The band "Live", "Live" in a studio album title, and a live album without files.
  for (const title of ['Throwing Copper', 'Secret Samadhi', 'Live Through This', 'Ten', 'Live at the Garden']) {
    assert.doesNotMatch(out, new RegExp(title), `${title} must not be listed`);
  }
  assert.doesNotMatch(out, /^\s*\d+\. Live — /m, 'the band "Live" must not be listed');

  // Multi-disc album: one entry, both discs' files counted, folder is the album folder.
  assert.match(out, /Pearl Jam — Live on Two Legs \(1998\)\s+\[Live\]\n\s+16 track files, 2 discs, 480\.0 MB\n\s+\/music\/Pearl Jam\/Live on Two Legs \(1998\)\n/);
  assert.match(out, /Total: 3 albums, 36 track files/);
  assert.match(out, /Unplugged Collection \(1994\)\s+\[Compilation, Live\]/);
  assert.match(out, /1 of these is also marked Compilation/);
  // Artists left without files are reported (Pearl Jam keeps "Ten").
  assert.match(out, /Artists left with no music files[^\n]*\n\s+- Only Live Band\s+\/music\/Only Live Band\n\s+- Various/);
  assert.doesNotMatch(out, /- Pearl Jam/);
  // Metadata profiles.
  assert.match(out, /"Standard" \(4 artists\): Live is ALLOWED \(untick it\); Compilation is allowed/);
  assert.match(out, /"Studio only" \(1 artist\): Live is off/);
  assert.match(out, /Settings → Profiles → Metadata Profiles → click the profile → Secondary Album Types → untick "Live" → Save/);
  assert.ok(!out.includes(KEY), 'the API key must never be printed');
  assert.ok(fake.calls.every((c) => c.key === KEY));
});

test('--delete without the right confirmation deletes nothing', async () => {
  for (const input of ['', 'yes\n', 'delete 2 albums\n', 'delete albums\n']) {
    const fake = await startFakeLidarr();
    const { code, out } = await run(['--delete'], { env: envFor(fake), input });
    assert.equal(code, 1, out);
    assert.match(out, /Type "delete 3 albums" to go ahead/);
    assert.match(out, /Cancelled\. Nothing was deleted\./);
    assert.deepEqual(writes(fake), [], `input ${JSON.stringify(input)} must not delete anything`);
  }
});

test('--delete with confirmation deletes each live album with deleteFiles and addImportListExclusion', async () => {
  const fake = await startFakeLidarr();
  const { code, out } = await run(['--delete'], { env: envFor(fake), input: 'delete 3 albums\n' });
  assert.equal(code, 0, out);
  const deletes = writes(fake);
  assert.deepEqual(
    deletes.map((c) => ({ method: c.method, path: c.path, query: c.query, key: c.key })),
    // Sorted by artist name: Only Live Band, Pearl Jam, Various.
    [40, 31, 50].map((id) => ({
      method: 'DELETE',
      path: `/api/v1/album/${id}`,
      query: { deleteFiles: 'true', addImportListExclusion: 'true' },
      key: KEY,
    })),
  );
  assert.deepEqual(fake.state.albums.map((a) => a.id).sort(), [10, 11, 20, 30, 32]);
  assert.match(out, /\[1\/3\] Deleted: Only Live Band — Alive in Stockholm \(2005\)/);
  assert.match(out, /\[3\/3\] Deleted: Various — Unplugged Collection \(1994\)/);
  assert.match(out, /Done: 3 live albums deleted/);
  assert.match(out, /2 artists now have no music files in Lidarr/);
  assert.ok(!fake.calls.some((c) => c.method === 'DELETE' && c.path.startsWith('/api/v1/artist')), 'artists are never deleted');
  assert.ok(!out.includes(KEY));
});

test('--delete stops at the first error', async () => {
  const fake = await startFakeLidarr({ failDeleteOf: 31 });
  const { code, out } = await run(['--delete'], { env: envFor(fake), input: 'delete 3 albums\n' });
  assert.equal(code, 1, out);
  assert.deepEqual(writes(fake).map((c) => c.path), ['/api/v1/album/40', '/api/v1/album/31']);
  assert.match(out, /\[2\/3\] FAILED: Pearl Jam — Live on Two Legs \(1998\)\n\s+Lidarr answered 500/);
  assert.match(out, /Stopped at the first error\. 1 of 3 deleted; the rest were not touched\./);
  assert.ok(fake.state.albums.some((a) => a.id === 50), 'albums after the failure are untouched');
});

test('a wrong API key or an unreachable Lidarr gives a plain message', async () => {
  const fake = await startFakeLidarr();
  const bad = await run([], { env: envFor(fake, 'wrong-key-5678') });
  assert.equal(bad.code, 1);
  assert.match(bad.out, /Lidarr refused the API key/);
  assert.ok(!bad.out.includes('wrong-key-5678'));

  const closed = createServer();
  await new Promise((r) => closed.listen(0, '127.0.0.1', r));
  const port = closed.address().port;
  await new Promise((r) => closed.close(r));
  const down = await run([], { env: envFile([`LIDARR_URL=http://127.0.0.1:${port}`, `LIDARR_API_KEY=${KEY}`]) });
  assert.equal(down.code, 1);
  assert.match(down.out, new RegExp(`Can't reach Lidarr at http://127\\.0\\.0\\.1:${port} \\(ECONNREFUSED\\)`));
  assert.ok(!down.out.includes(KEY));

  const missing = await run([], { env: envFile(['LIDARR_URL=http://127.0.0.1:1']) });
  assert.equal(missing.code, 1);
  assert.match(missing.out, /LIDARR_API_KEY isn't set/);
});
