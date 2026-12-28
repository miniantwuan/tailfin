// tools/lidarr/merge-discs.mjs against its own small fake Lidarr. Response shapes follow Lidarr's v1 API
// (Lidarr/Lidarr v3.1.0.4875 350860e and develop 0da1454, src/Lidarr.Api.V1): Config/NamingConfigResource.cs
// (+ NamingExampleResource.cs: GET adds the "basic" fields, PUT's ToModel copies every model field from
// the body and answers 202 with the saved config), Config/NamingConfigController.GetExamples,
// Artist/ArtistResource.cs, Albums/AlbumResource.cs + MediumResource.cs, TrackFiles/TrackFileResource.cs,
// Tracks/RenameTrackResource.cs, Commands/CommandResource.cs.
// The fake renders paths the way NzbDrone.Core/Organizer/FileNameBuilder does for the tokens used here
// (multi-disc format when the album has more than one medium; empty parts dropped; '"' removed as an
// illegal character), GET /rename lists only files whose path differs from the CURRENT config
// (RenameTrackFileService.GetPreviews), and RenameFiles moves only the listed files, skipping (and
// only logging) a file whose target already exists, then reports "N selected track files renamed for X".
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '../../tools/lidarr/merge-discs.mjs');
const { jellyfinSeesDisc, deriveFormat, findDiscFolders } = await import(SCRIPT);
const KEY = 'secret-lidarr-key-1234';
const ROOT = '/mediapool/music';
const FLAC = { quality: { id: 6, name: 'FLAC' }, revision: { version: 1, real: 0, isRepack: false } };

// Lidarr's defaults (NzbDrone.Core/Organizer/NamingConfig.Default).
const STANDARD = '{Album Title} ({Release Year})/{Artist Name} - {Album Title} - {track:00} - {Track Title}';
const MULTI = '{Album Title} ({Release Year})/{Medium Format} {medium:00}/{Artist Name} - {Album Title} - {track:00} - {Track Title}';
const MERGED = '{Album Title} ({Release Year})/{Artist Name} - {Album Title} - {medium:00}-{track:00} - {Track Title}';

const pad = (n) => String(n).padStart(2, '0');
function render(format, { artistName, albumTitle, year, mediumFormat, medium, track, title }) {
  const values = { 'artist name': artistName, 'album title': albumTitle, 'release year': year, 'medium format': mediumFormat, 'track title': title };
  return format
    .split(/[\\/]/)
    .filter(Boolean)
    .map((part) =>
      part
        .replace(/\{medium:00\}/gi, pad(medium))
        .replace(/\{track:00\}/gi, pad(track))
        .replace(/\{([A-Za-z]+[ ._-][A-Za-z]+)\}/g, (_, t) => values[t.toLowerCase().replace(/[._-]/, ' ')] ?? '')
        .replaceAll('"', '')
        .trim(),
    )
    .filter(Boolean)
    .join('/');
}

const artist = (id, artistName) => ({
  id,
  artistMetadataId: id + 100,
  status: 'continuing',
  ended: false,
  artistName,
  foreignArtistId: `0000000${id}-0000-4000-8000-000000000000`,
  artistType: 'Group',
  disambiguation: '',
  links: [],
  images: [],
  path: `${ROOT}/${artistName}`,
  qualityProfileId: 1,
  metadataProfileId: 1,
  monitored: true,
  monitorNewItems: 'all',
  rootFolderPath: ROOT,
  genres: [],
  cleanName: artistName.toLowerCase().replace(/\W/g, ''),
  sortName: artistName.toLowerCase(),
  tags: [],
  added: '2024-01-01T00:00:00Z',
  ratings: { votes: 0, value: 0 },
  statistics: { albumCount: 1, trackFileCount: 2, trackCount: 2, totalTrackCount: 2, sizeOnDisk: 1, percentOfTracks: 100 },
});

function fixture({ renameTracks = true, standardTrackFormat = STANDARD, multiDiscTrackFormat = MULTI } = {}) {
  const naming = {
    renameTracks,
    replaceIllegalCharacters: true,
    colonReplacementFormat: 4,
    standardTrackFormat,
    multiDiscTrackFormat,
    artistFolderFormat: '{Artist Name}',
    includeArtistName: true,
    includeAlbumTitle: true,
    includeQuality: false,
    replaceSpaces: false,
    separator: ' - ',
    numberStyle: '{track:00}',
    id: 1,
  };
  const artists = [artist(1, 'Band X'), artist(2, 'Other Band'), artist(3, 'Quiet Artist')];
  const albums = [];
  const files = [];
  let fileId = 500;

  // `folders` overrides the disc folder names (files placed by hand); `oddFile` gives one file an old name.
  function addAlbum(id, artistId, title, year, mediaFormats, { folders, oddFile } = {}) {
    const ar = artists.find((a) => a.id === artistId);
    const media = mediaFormats.map((f, i) => ({ mediumNumber: i + 1, mediumName: '', mediumFormat: f }));
    albums.push({
      id,
      title,
      disambiguation: '',
      overview: '',
      artistId,
      foreignAlbumId: `a${id}`,
      monitored: true,
      anyReleaseOk: true,
      profileId: 1,
      duration: 1000,
      albumType: 'Album',
      secondaryTypes: [],
      mediumCount: media.length,
      ratings: { votes: 0, value: 0 },
      releaseDate: `${year}-03-06T00:00:00Z`,
      releases: [],
      genres: [],
      media,
      images: [],
      links: [],
      statistics: { trackFileCount: media.length * 2, trackCount: media.length * 2, totalTrackCount: media.length * 2, sizeOnDisk: 1, percentOfTracks: 100 },
    });
    for (const m of media) {
      for (let t = 1; t <= 2; t++) {
        const f = { id: fileId++, artistId, albumId: id, _medium: m.mediumNumber, _track: t, _title: `Song ${m.mediumNumber}-${t}` };
        f.path = `${ar.path}/${render(media.length > 1 ? naming.multiDiscTrackFormat : naming.standardTrackFormat, info(f, ar, albums.at(-1)))}.flac`;
        if (folders) f.path = f.path.replace(/\/[^/]+\/([^/]+)$/, `/${folders[m.mediumNumber - 1]}/$1`);
        if (oddFile && m.mediumNumber === 1 && t === 1) f.path = `${ar.path}/${title} (${year})/01 Old Name.flac`;
        files.push(f);
      }
    }
  }
  addAlbum(10, 1, 'Double Vinyl', 2019, ['12" Vinyl', '12" Vinyl']); // "12 Vinyl 01", "12 Vinyl 02": split
  addAlbum(11, 1, 'Two CDs', 2015, ['CD', 'CD']); // "CD 01", "CD 02": fine
  addAlbum(12, 1, 'Single Disc', 2010, ['Digital Media'], { oddFile: true }); // one file differs from the format: not ours
  addAlbum(20, 2, 'Enhanced', 2005, ['Enhanced CD', 'Enhanced CD']); // split
  addAlbum(21, 2, 'Box', 2008, ['CD', 'CD'], { folders: ['Disc 1', 'Disc 2'] }); // fine
  addAlbum(22, 2, 'Mixed', 2012, ['CD', '8cm CD']); // "CD 01" fine, "8cm CD 02" not: split
  addAlbum(30, 3, 'Calm', 2001, ['CD']);
  return { naming, artists, albums, files, commands: [] };
}

function info(f, ar, album) {
  return { artistName: ar.artistName, albumTitle: album.title, year: album.releaseDate.slice(0, 4), mediumFormat: album.media[f._medium - 1].mediumFormat, medium: f._medium, track: f._track, title: f._title };
}

const fakes = [];
after(() => fakes.forEach((f) => f.server.close()));

/** A fake Lidarr v1 API. Options: fixture options; blockFile (a file id RenameFiles skips, as when its target exists). */
async function startFakeLidarr({ blockFile = null, ...opts } = {}) {
  const s = fixture(opts);
  const calls = [];
  let nextCommand = 1;
  const fileOut = ({ _medium, _track, _title, ...f }) => ({ ...f, size: 30_000_000, dateAdded: '2024-01-01T00:00:00Z', releaseGroup: 'GRP', quality: FLAC, qualityWeight: 1001, customFormats: [], customFormatScore: 0, indexerFlags: 0, mediaInfo: { audioChannels: 2, audioBitRate: '900 kbps', audioCodec: 'FLAC', audioBits: '16bit', audioSampleRate: '44.1kHz' }, qualityCutoffNotMet: false });
  const target = (f) => {
    const ar = s.artists.find((a) => a.id === f.artistId);
    const album = s.albums.find((a) => a.id === f.albumId);
    if (!s.naming.renameTracks) return `${ar.path}/${f.path.split('/').pop()}`;
    return `${ar.path}/${render(album.media.length > 1 ? s.naming.multiDiscTrackFormat : s.naming.standardTrackFormat, info(f, ar, album))}.flac`;
  };
  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(body === undefined ? '' : JSON.stringify(body));
  };

  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://x');
    const body = raw ? JSON.parse(raw) : undefined;
    calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, key: req.headers['x-api-key'] });
    if (req.headers['x-api-key'] !== KEY) return json(res, 401, undefined);
    const p = url.pathname;
    const q = url.searchParams;
    let m;
    if (req.method === 'GET') {
      if (p === '/api/v1/system/status') return json(res, 200, { appName: 'Lidarr', version: '3.1.0.4875' });
      if (p === '/api/v1/config/naming') return json(res, 200, s.naming);
      if (p === '/api/v1/config/naming/examples') {
        const cfg = Number(q.get('id') ?? 0) === 0 ? s.naming : { standardTrackFormat: q.get('standardTrackFormat'), multiDiscTrackFormat: q.get('multiDiscTrackFormat') };
        const sample = { artistName: 'The Artist Name', albumTitle: 'The Album Title', year: '2020', mediumFormat: 'CD', medium: 1, track: 3, title: 'Track Title (1)' };
        return json(res, 200, { singleTrackExample: `${render(cfg.standardTrackFormat, sample)}.flac`, multiDiscTrackExample: `${render(cfg.multiDiscTrackFormat, sample)}.flac`, artistFolderExample: 'The Artist Name' });
      }
      if (p === '/api/v1/artist') return json(res, 200, s.artists);
      if (p === '/api/v1/album') return json(res, 200, q.has('artistId') ? s.albums.filter((a) => a.artistId === Number(q.get('artistId'))) : s.albums);
      if (p === '/api/v1/trackfile') {
        const ids = q.getAll('albumId').map(Number);
        if (ids.length) return json(res, 200, s.files.filter((f) => ids.includes(f.albumId)).map(fileOut));
        if (q.has('artistId')) return json(res, 200, s.files.filter((f) => f.artistId === Number(q.get('artistId'))).map(fileOut));
        return json(res, 400, { message: 'artistId, albumId, trackFileIds or unmapped must be provided' });
      }
      if (p === '/api/v1/rename') {
        const artistId = Number(q.get('artistId'));
        const albumId = q.has('albumId') ? Number(q.get('albumId')) : null;
        const rows = s.files
          .filter((f) => f.artistId === artistId && (albumId === null || f.albumId === albumId))
          .map((f) => ({ artistId, albumId: f.albumId, trackNumbers: [f._track], trackFileId: f.id, existingPath: f.path, newPath: target(f) }))
          .filter((r) => r.existingPath !== r.newPath);
        return json(res, 200, rows);
      }
      if ((m = /^\/api\/v1\/command\/(\d+)$/.exec(p))) {
        const c = s.commands.find((x) => x.id === Number(m[1]));
        if (!c) return json(res, 404, { message: 'NotFound' });
        if (c.status === 'queued') {
          const ar = s.artists.find((a) => a.id === c.body.artistId);
          let renamed = 0;
          for (const id of c.body.files) {
            const f = s.files.find((x) => x.id === id);
            if (!f || id === blockFile) continue; // FileAlreadyExistsException: only logged
            const to = target(f);
            if (to !== f.path) {
              f.path = to;
              renamed++;
            }
          }
          Object.assign(c, { status: 'completed', result: 'successful', started: new Date().toISOString(), ended: new Date().toISOString(), message: `${renamed} selected track files renamed for ${ar.artistName}` });
        }
        return json(res, 200, c);
      }
    }
    if (req.method === 'PUT' && (p === '/api/v1/config/naming' || p === '/api/v1/config/naming/1')) {
      // NamingConfigResourceMapper.ToModel: every model field comes from the body.
      for (const k of ['renameTracks', 'replaceIllegalCharacters']) s.naming[k] = body[k] ?? false;
      s.naming.colonReplacementFormat = body.colonReplacementFormat ?? 0;
      for (const k of ['standardTrackFormat', 'multiDiscTrackFormat', 'artistFolderFormat']) s.naming[k] = body[k] ?? null;
      return json(res, 202, s.naming);
    }
    if (req.method === 'POST' && p === '/api/v1/command') {
      const { name, ...rest } = body;
      const c = { id: nextCommand++, name, commandName: 'Rename Files', body: { sendUpdatesToClient: true, requiresDiskAccess: true, name, ...rest }, priority: 'normal', status: 'queued', result: 'unknown', queued: new Date().toISOString(), trigger: 'manual' };
      s.commands.push(c);
      return json(res, 201, { ...c });
    }
    json(res, 404, { message: 'NotFound' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const fake = { server, state: s, calls, url: `http://127.0.0.1:${server.address().port}` };
  fakes.push(fake);
  return fake;
}

function envFor(fake, key = KEY) {
  const path = join(mkdtempSync(join(tmpdir(), 'merge-discs-')), '.env');
  writeFileSync(path, ['# Twuanflix', `LIDARR_URL="${fake.url}/"`, `LIDARR_API_KEY=${key}`].join('\n'));
  return path;
}

function run(args, { env, input } = {}) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env: { ...process.env, TWUANFLIX_ENV_FILE: env, TWUANFLIX_POLL_MS: '5' } });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolveRun({ code, out }));
    if (input !== undefined) child.stdin.write(input);
    child.stdin.end();
  });
}

const writes = (fake) => fake.calls.filter((c) => c.method !== 'GET');
const pathsOf = (s, albumIds) => s.files.filter((f) => albumIds.includes(f.albumId)).map((f) => f.path);
const idsOf = (s, albumIds) => s.files.filter((f) => albumIds.includes(f.albumId)).map((f) => f.id);

test("Jellyfin's disc-folder rule", () => {
  for (const name of ['CD 01', 'cd1', 'Disc 2', 'disk 3', 'Disc.2', 'CD-02', 'Vol. 1', 'Volume 2', 'Digital Media 01', 'Part 2', 'Act 1', 'CD 01 Bonus', '(Disc 1)']) assert.ok(jellyfinSeesDisc(name), name);
  for (const name of ['12 Vinyl 01', 'Vinyl 01', 'Enhanced CD 01', '8cm CD 02', '10 Vinyl 03', 'CDs 1', 'CD', 'Disc One', 'DVD 01', 'SACD 01', 'Bonus Disc 1', 'CD 99999999999']) assert.ok(!jellyfinSeesDisc(name), name);
});

test('the new format is derived from the Standard Track Format, and unusual formats are refused', () => {
  const ok = deriveFormat({ standardTrackFormat: STANDARD, multiDiscTrackFormat: MULTI });
  assert.equal(ok.format, MERGED);
  assert.equal(ok.depth, 2);
  assert.equal(ok.albumFoldersDiffer, false);
  // Custom padding and separators are kept; only "{medium:00}-" is added.
  assert.equal(deriveFormat({ standardTrackFormat: '{Artist Name}/{Album Title}/{track} {Track Title}', multiDiscTrackFormat: '{Artist Name}/{Album Title}/Disc {medium}/{track} {Track Title}' }).format, '{Artist Name}/{Album Title}/{medium:00}-{track} {Track Title}');
  // Already merged: nothing to change, still finds old disc folders one level deeper.
  assert.deepEqual(deriveFormat({ standardTrackFormat: STANDARD, multiDiscTrackFormat: MERGED }), { format: MERGED, depth: 2, albumFoldersDiffer: false });
  for (const [standardTrackFormat, multiDiscTrackFormat, why] of [
    ['{Album Title}/{Original Title}', MULTI, /original file name/],
    ['{Album Title}/{medium:00}{track:00} {Track Title}', MULTI, /already has a disc token/],
    ['{Album Title}/{Track Title}', MULTI, /exactly one track number/],
    [STANDARD, '{Medium Format} {medium:00}/{Album Title} ({Release Year})/{Artist Name} - {track:00} - {Track Title}', /somewhere other than just above the file/],
    [STANDARD, '{Album Title}/Extra/{Track Title} - {track:00}', /different number of folders/],
  ]) {
    const r = deriveFormat({ standardTrackFormat, multiDiscTrackFormat });
    assert.match(r.problem ?? '', why, standardTrackFormat);
    assert.match(r.suggestion, /Multi Disc Track Format/);
  }
});

test('findDiscFolders groups an artist\'s files by album and flags folders Jellyfin misses', () => {
  const s = fixture();
  const found = findDiscFolders(s.files.filter((f) => f.artistId === 2), `${ROOT}/Other Band/`, 2);
  const by = Object.fromEntries(found.map((a) => [a.albumId, a]));
  assert.deepEqual([...by[20].odd], ['Enhanced CD 01', 'Enhanced CD 02']);
  assert.deepEqual([...by[21].odd], []);
  assert.deepEqual([...by[22].discFolders], ['CD 01', '8cm CD 02']);
  assert.deepEqual([...by[22].odd], ['8cm CD 02']);
  assert.deepEqual([...by[22].albumFolders], ['Mixed (2012)']);
});

test('list mode shows the naming settings, the proposed format and the split albums, and changes nothing', async () => {
  const fake = await startFakeLidarr();
  const { code, out } = await run([], { env: envFor(fake) });
  assert.equal(code, 0, out);
  assert.deepEqual(writes(fake), [], 'list mode must not change anything');
  assert.match(out, /List only: nothing will be changed/);
  assert.ok(out.includes(`Rename Tracks:            on\n  Standard Track Format:    ${STANDARD}\n  Multi Disc Track Format:  ${MULTI}\n  Artist Folder Format:     {Artist Name}`), out);
  assert.ok(out.includes(`  now: ${MULTI}\n  new: ${MERGED}`), out);
  assert.match(out, /Lidarr's own example of the new format: The Album Title \(2020\)\/The Artist Name - The Album Title - 01-03 - Track Title \(1\)\.flac/);
  assert.match(out, /Albums split by disc folders Jellyfin doesn't recognise \(3\):/);
  assert.match(out, /1\. Band X — Double Vinyl \(2019\)\n\s+Folders:\s+"12 Vinyl 01", "12 Vinyl 02"\n\s+Plan:\s+move 4 files into "Double Vinyl \(2019\)", disc number added to each file name/);
  assert.match(out, /2\. Other Band — Enhanced \(2005\)\n\s+Folders:\s+"Enhanced CD 01", "Enhanced CD 02"/);
  assert.match(out, /3\. Other Band — Mixed \(2012\)\n\s+Folders:\s+"8cm CD 02", "CD 01" \(not recognised: "8cm CD 02"\)/);
  assert.match(out, /Total: 3 albums by 2 artists, 12 files to move\./);
  assert.match(out, /Left alone, disc folders Jellyfin already recognises \(2\):\n\s+- Band X — Two CDs \(2015\): "CD 01", "CD 02"\n\s+- Other Band — Box \(2008\): "Disc 1", "Disc 2"/);
  assert.doesNotMatch(out, /Single Disc|Calm|Quiet Artist —/);
  assert.match(out, /Preview Rename \(Organize\) works from the current naming settings, so right now it shows nothing to move/);
  assert.match(out, /zfs snapshot mediapool@before-disc-merge/);
  assert.match(out, /run again with --apply/);
  assert.ok(!out.includes(KEY), 'the API key must never be printed');
  assert.ok(fake.calls.every((c) => c.key === KEY));
  // The examples call carries the proposed config, read-only.
  const ex = fake.calls.find((c) => c.path === '/api/v1/config/naming/examples');
  assert.equal(ex.query.multiDiscTrackFormat, MERGED);
  assert.equal(ex.query.id, '1');
});

test('--apply without the right confirmation changes nothing', async () => {
  for (const input of ['', 'yes\n', 'merge 2 albums\n', 'Merge 3 albums\n']) {
    const fake = await startFakeLidarr();
    const { code, out } = await run(['--apply'], { env: envFor(fake), input });
    assert.equal(code, 1, out);
    assert.match(out, /Type "merge 3 albums" to go ahead/);
    assert.match(out, /Cancelled\. Nothing was changed\./);
    assert.deepEqual(writes(fake), [], `input ${JSON.stringify(input)} must not change anything`);
  }
});

test('--apply changes only the Multi Disc Track Format, then renames only the split albums, one artist at a time', async () => {
  const fake = await startFakeLidarr();
  const s = fake.state;
  const before = { ...s.naming };
  const left = JSON.stringify(pathsOf(s, [11, 12, 21, 30]));
  const { code, out } = await run(['--apply'], { env: envFor(fake), input: 'merge 3 albums\n' });
  assert.equal(code, 0, out);

  const w = writes(fake);
  assert.deepEqual(
    w.map((c) => `${c.method} ${c.path}${c.body?.name ? ` ${c.body.name} ${c.body.artistId}` : ''}`),
    ['PUT /api/v1/config/naming', 'POST /api/v1/command RenameFiles 1', 'POST /api/v1/command RenameFiles 2'],
  );
  // The PUT sends back the whole object it read, with one field changed.
  assert.deepEqual(w[0].body, { ...before, multiDiscTrackFormat: MERGED });
  assert.deepEqual(s.naming, { ...before, multiDiscTrackFormat: MERGED });
  // RenameFiles names only the split albums' files, in Lidarr's command shape.
  assert.deepEqual(w[1].body, { name: 'RenameFiles', artistId: 1, files: idsOf(s, [10]) });
  assert.deepEqual(w[2].body, { name: 'RenameFiles', artistId: 2, files: idsOf(s, [20, 22]) });
  // The rename preview was read after the format change, per album.
  const putAt = fake.calls.findIndex((c) => c.method === 'PUT');
  assert.deepEqual(fake.calls.filter((c, i) => c.path === '/api/v1/rename' && i > putAt).map((c) => c.query), [{ artistId: '1', albumId: '10' }, { artistId: '2', albumId: '20' }, { artistId: '2', albumId: '22' }]);
  // Artist 1 finished before artist 2 was looked at.
  const firstCmd = fake.calls.findIndex((c) => c.path === '/api/v1/command/1');
  assert.ok(firstCmd > 0 && firstCmd < fake.calls.findIndex((c) => c.path === '/api/v1/rename' && c.query.artistId === '2'));

  // Results: split albums in one folder with disc numbers; everything else exactly as before.
  assert.deepEqual(pathsOf(s, [10]), [1, 2].flatMap((d) => [1, 2].map((t) => `${ROOT}/Band X/Double Vinyl (2019)/Band X - Double Vinyl - 0${d}-0${t} - Song ${d}-${t}.flac`)));
  assert.deepEqual(pathsOf(s, [22]).map((p) => p.replace(`${ROOT}/Other Band/`, '')), ['Mixed (2012)/Other Band - Mixed - 01-01 - Song 1-1.flac', 'Mixed (2012)/Other Band - Mixed - 01-02 - Song 1-2.flac', 'Mixed (2012)/Other Band - Mixed - 02-01 - Song 2-1.flac', 'Mixed (2012)/Other Band - Mixed - 02-02 - Song 2-2.flac']);
  assert.equal(JSON.stringify(pathsOf(s, [11, 12, 21, 30])), left, '"CD 01" / "Disc 1" albums, the odd single-disc file and other artists must not move');
  assert.ok(!fake.calls.some((c) => c.method === 'DELETE'));
  assert.ok(!fake.calls.some((c) => c.query.artistId === '3' && c.path !== '/api/v1/trackfile'));

  assert.match(out, /Multi Disc Track Format changed to: \{Album Title\}/);
  assert.match(out, /\[1\/2\] Band X\n\s+Double Vinyl \(2019\): 4 files to move, from "12 Vinyl 01", "12 Vinyl 02"\n\s+Double Vinyl \(2019\)\/12 Vinyl 01\/Band X - Double Vinyl - 01 - Song 1-1\.flac\n\s+→ Double Vinyl \(2019\)\/Band X - Double Vinyl - 01-01 - Song 1-1\.flac/);
  assert.match(out, /Renamed 4 files; the album is now in one folder\./);
  assert.match(out, /\[2\/2\] Other Band\n[\s\S]*Renamed 8 files; 2 albums are now in one folder each\./);
  assert.match(out, /Done: 3 albums merged into one folder each\./);
  assert.match(out, /Dashboard → Libraries → Scan All Libraries/);
  assert.match(out, /play counts and favourites on the songs should carry over/);
  assert.ok(!out.includes(KEY));

  // Running it again: format already set, nothing left to merge, nothing written.
  const n = fake.calls.length;
  const again = await run(['--apply'], { env: envFor(fake) });
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /already keeps all discs in the album folder/);
  assert.match(again.out, /No albums are split by disc folders Jellyfin doesn't recognise\.\n[\s\S]*Nothing to merge\./);
  assert.deepEqual(fake.calls.slice(n).filter((c) => c.method !== 'GET'), []);
});

test('--apply stops at the first artist Lidarr didn\'t fully rename', async () => {
  const blocked = fixture().files.find((f) => f.albumId === 10 && f._medium === 2).id;
  const fake = await startFakeLidarr({ blockFile: blocked });
  const s = fake.state;
  const other = JSON.stringify(pathsOf(s, [20, 22]));
  const { code, out } = await run(['--apply'], { env: envFor(fake), input: 'merge 3 albums\n' });
  assert.equal(code, 1, out);
  assert.deepEqual(writes(fake).map((c) => `${c.method} ${c.path}`), ['PUT /api/v1/config/naming', 'POST /api/v1/command']);
  assert.match(out, /FAILED: Lidarr renamed 3 of 4 files, still split: Double Vinyl \("12 Vinyl 02"\)/);
  assert.match(out, /Stopped at the first error\. 0 albums merged; the remaining artists were not touched\. The new Multi Disc Track Format stays in place/);
  assert.equal(JSON.stringify(pathsOf(s, [20, 22])), other);
});

test('with Rename Tracks off, it explains and changes nothing', async () => {
  const fake = await startFakeLidarr({ renameTracks: false });
  let r = await run([], { env: envFor(fake) });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Rename Tracks:\s+off/);
  assert.match(r.out, /Albums split by disc folders Jellyfin doesn't recognise \(3\)/);
  assert.match(r.out, /Rename Tracks is off in Lidarr .* can't move these files into one folder\.\nThe tool doesn't turn it on/);
  r = await run(['--apply'], { env: envFor(fake), input: 'merge 3 albums\n' });
  assert.equal(r.code, 1, r.out);
  assert.doesNotMatch(r.out, /Type "merge/);
  assert.deepEqual(writes(fake), []);
});

test('unusual formats stop with a suggestion, and bad settings give plain messages', async () => {
  const fake = await startFakeLidarr({ standardTrackFormat: '{Album Title}/{Original Title}' });
  let r = await run(['--apply'], { env: envFor(fake), input: 'merge 3 albums\n' });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /These formats are unusual.*\n\s+The Standard Track Format uses the original file name/);
  assert.match(r.out, /What it would suggest instead: Settings → Media Management → Multi Disc Track Format/);
  assert.deepEqual(writes(fake), []);

  const ok = await startFakeLidarr();
  r = await run(['--bogus'], { env: envFor(ok) });
  assert.equal(r.code, 2);
  assert.match(r.out, /Unknown option: --bogus/);
  r = await run([], { env: envFor(ok, 'wrong-key-5678') });
  assert.equal(r.code, 1);
  assert.match(r.out, /Lidarr refused the API key/);
  assert.ok(!r.out.includes('wrong-key-5678'));
});
