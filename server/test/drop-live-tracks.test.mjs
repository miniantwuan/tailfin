// tools/lidarr/drop-live-tracks.mjs against its own small fake Lidarr. Response shapes follow Lidarr's
// v1 API (Lidarr/Lidarr develop 0da1454 and v3.1.0.4875, src/Lidarr.Api.V1): Albums/AlbumResource.cs,
// Albums/AlbumReleaseResource.cs, Albums/MediumResource.cs, Tracks/TrackResource.cs,
// TrackFiles/TrackFileResource.cs, Commands/CommandResource.cs, Config/MediaManagementConfigResource.cs.
// The fake's ManualImport and DELETE /trackfile mimic ManualImportService/ImportApprovedTracks and
// TrackFileController: the named edition becomes the monitored one, existing files are re-linked in
// place (old record replaced by a new id), deleting a file detaches its tracks. Files not re-linked
// (the live ones) keep their record, AlbumId and links to the old edition's tracks. GET /trackfile
// follows MediaFileRepository: ?albumId= / ?artistId= only return files linked to a track of a
// monitored release (GetFilesByAlbum/GetFilesByArtist), ?unmapped=true files no track links to, and
// GET /trackfile/{id} any record (404 when there is none).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '../../tools/lidarr/drop-live-tracks.mjs');
const { isLiveTitle } = await import(SCRIPT);
const KEY = 'secret-lidarr-key-1234';
const FLAC = { quality: { id: 6, name: 'FLAC' }, revision: { version: 1, real: 0, isRepack: false } };

const artist = (id, artistName) => ({
  id,
  artistMetadataId: id + 100,
  artistName,
  foreignArtistId: `0000000${id}-0000-4000-8000-000000000000`,
  path: `/music/${artistName}`,
  monitored: true,
  qualityProfileId: 1,
  metadataProfileId: 1,
});

/**
 * Builds the fixture. Each release lists its tracks as [disc, title, recording, hasFileOnDisk].
 * Files exist only for the monitored release's tracks marked true.
 */
function fixture() {
  const artists = [artist(1, 'Beartooth'), artist(2, 'The Rolling Stones'), artist(3, 'Example Band')];
  const albums = [];
  const releases = [];
  const tracks = [];
  const files = [];
  let trackId = 1;
  let fileId = 500;

  function addAlbum(id, artistId, title, rels) {
    albums.push({ id, artistId, title, disambiguation: '', foreignAlbumId: `a${id}`, monitored: true, anyReleaseOk: true, profileId: 1, albumType: 'Album', secondaryTypes: [], releaseDate: '2018-06-01T00:00:00Z', genres: [], images: [], links: [] });
    for (const r of rels) {
      const discs = [...new Set(r.tracks.map((t) => t[0]))];
      releases.push({
        id: r.id,
        albumId: id,
        foreignReleaseId: `r${r.id}`,
        title: r.title,
        status: 'Official',
        duration: 1000,
        trackCount: r.tracks.length,
        mediumCount: discs.length,
        media: discs.map((d) => ({ mediumNumber: d, mediumName: '', mediumFormat: r.mediumFormat ?? 'CD' })),
        disambiguation: r.disambiguation ?? '',
        country: r.country,
        label: ['Label'],
        format: r.format,
        monitored: !!r.monitored,
      });
      const perDisc = {};
      for (const [disc, ttitle, rec, has] of r.tracks) {
        perDisc[disc] = (perDisc[disc] ?? 0) + 1;
        const t = {
          id: trackId++,
          artistId,
          foreignTrackId: `t${trackId}`,
          foreignRecordingId: rec,
          trackFileId: 0,
          albumId: id,
          explicit: false,
          absoluteTrackNumber: perDisc[disc],
          trackNumber: String(perDisc[disc]),
          title: ttitle,
          duration: 200000,
          mediumNumber: disc,
          hasFile: false,
          ratings: { votes: 0, value: 0 },
          _releaseId: r.id,
        };
        tracks.push(t);
        if (r.monitored && has) {
          const ar = artists.find((a) => a.id === artistId);
          const f = {
            id: fileId++,
            artistId,
            albumId: id,
            path: `${ar.path}/${title}/${disc}-${String(perDisc[disc]).padStart(2, '0')} ${ttitle.replace(/\//g, '_')}.flac`,
            size: 30_000_000,
            dateAdded: '2024-01-01T00:00:00Z',
            releaseGroup: 'GRP',
            quality: FLAC,
            qualityWeight: 1001,
            customFormats: [],
            customFormatScore: 0,
            indexerFlags: 0,
            mediaInfo: { audioChannels: 2, audioBitRate: '900 kbps', audioCodec: 'FLAC', audioBits: '16bit', audioSampleRate: '44.1kHz' },
            qualityCutoffNotMet: false,
          };
          files.push(f);
          t.trackFileId = f.id;
        }
      }
    }
  }

  // Planned: 2 live songs; editions 102 and 105 both fit, 105 wins (same format as now: CD).
  // "The Last Riff" has a different recording id on the target editions, so it matches by title.
  addAlbum(10, 1, 'Below', [
    { id: 101, title: 'Below (Deluxe)', format: 'CD', country: ['XW'], monitored: true, tracks: [[1, 'Below', 'recA', true], [1, 'The Last Riff', 'recB', true], [1, 'Below (Live)', 'recC', true], [1, 'Disease - Live at Rock am Ring', 'recD', true]] },
    { id: 102, title: 'Below', format: 'Digital Media', country: ['XW'], mediumFormat: 'Digital Media', tracks: [[1, 'Below', 'recA'], [1, 'The Last Riff', 'recB2']] },
    { id: 103, title: 'Below', disambiguation: 'Japan bonus', format: 'CD', country: ['JP'], tracks: [[1, 'Below', 'recA'], [1, 'The Last Riff', 'recB'], [1, 'Bonus', 'recE']] },
    { id: 104, title: 'Below', format: 'Vinyl', country: ['US'], tracks: [[1, 'Below', 'recA'], [1, 'Below (Live)', 'recC']] },
    { id: 105, title: 'Below', format: 'CD', country: ['DE'], tracks: [[1, 'Below', 'recA'], [1, 'The Last Riff', 'recB2']] },
  ]);
  // Planned, multi-disc: disc 2 is live.
  addAlbum(20, 2, 'Tattoo You', [
    { id: 201, title: 'Tattoo You', disambiguation: 'super deluxe', format: '2xCD', country: ['XE'], monitored: true, tracks: [[1, 'Start Me Up', 'st1', true], [1, 'Hang Fire', 'st2', true], [1, 'Slave', 'st3', true], [2, 'Start Me Up (Live at Wembley Stadium, 1982)', 'st4', true], [2, 'Miss You - Live', 'st5', true]] },
    { id: 202, title: 'Tattoo You', format: 'CD', country: ['US'], tracks: [[1, 'Start Me Up', 'st1'], [1, 'Hang Fire', 'st2'], [1, 'Slave', 'st3']] },
  ]);
  // Skipped: a studio bonus song isn't on any edition without the live song.
  addAlbum(30, 2, 'Sticky Fingers', [
    { id: 301, title: 'Sticky Fingers', disambiguation: 'super deluxe', format: '2xCD', country: ['XE'], monitored: true, tracks: [[1, 'Brown Sugar', 'sf1', true], [1, 'Sway', 'sf2', true], [2, 'Brown Sugar (Alternate Version)', 'sf3', true], [2, 'Brown Sugar - Live at the Roundhouse / 1971', 'sf4', true]] },
    { id: 302, title: 'Sticky Fingers', format: 'CD', country: ['GB'], tracks: [[1, 'Brown Sugar', 'sf1'], [1, 'Sway', 'sf2']] },
    { id: 303, title: 'Sticky Fingers', disambiguation: 'deluxe', format: 'CD', country: ['GB'], tracks: [[1, 'Brown Sugar', 'sf1'], [1, 'Sway', 'sf2'], [1, 'Wild Horses (Acoustic)', 'sf5']] },
  ]);
  // Not listed: song names with "live" in them, none of them live recordings.
  addAlbum(40, 3, 'Names', [
    { id: 401, title: 'Names', format: 'CD', country: ['US'], monitored: true, tracks: [[1, 'Live Wire', 'n1', true], [1, 'Alive', 'n2', true], [1, 'Live Forever', 'n3', true], [1, 'Lives', 'n4', true]] },
    { id: 402, title: 'Names', format: 'CD', country: ['US'], tracks: [[1, 'Live Wire', 'n1'], [1, 'Alive', 'n2']] },
  ]);
  // Not listed: live songs, but no files for them.
  addAlbum(50, 3, 'Concert Extras', [
    { id: 501, title: 'Concert Extras', format: 'CD', country: ['US'], monitored: true, tracks: [[1, 'Song', 'c1', true], [1, 'Song (Live)', 'c2', false]] },
    { id: 502, title: 'Concert Extras', format: 'CD', country: ['US'], tracks: [[1, 'Song', 'c1']] },
  ]);
  return { artists, albums, releases, tracks, files, commands: [] };
}

const fakes = [];
after(() => fakes.forEach((f) => f.server.close()));

/**
 * A fake Lidarr v1 API. `importStatus` sets how ManualImport ends; `importSkipsLast` leaves one file
 * unlinked. Set `fake.onRequest(req)` to change state mid-run, `fake.failDeletes` to make DELETE answer 500.
 */
async function startFakeLidarr({ importStatus = 'completed', importSkipsLast = false } = {}) {
  const s = fixture();
  const calls = [];
  let nextFile = 9000;
  let nextCommand = 1;

  const monitored = (albumId) => s.releases.find((r) => r.albumId === albumId && r.monitored);
  const trackOut = ({ _releaseId, ...t }) => ({ ...t, hasFile: t.trackFileId > 0 });
  const tracksOfAlbum = (albumId) => s.tracks.filter((t) => t._releaseId === monitored(albumId)?.id);
  const releaseOut = (r) => {
    const { albumId, ...rest } = r;
    return { ...rest, albumId };
  };
  function albumOut(a, withArtist) {
    const ts = tracksOfAlbum(a.id);
    const withFile = ts.filter((t) => t.trackFileId > 0);
    const rel = s.releases.filter((r) => r.albumId === a.id);
    return {
      ...a,
      duration: monitored(a.id)?.duration ?? 0,
      mediumCount: monitored(a.id)?.mediumCount ?? 0,
      media: monitored(a.id)?.media ?? [],
      releases: rel.map(releaseOut),
      statistics: {
        trackFileCount: withFile.length,
        trackCount: ts.length,
        totalTrackCount: ts.length,
        sizeOnDisk: withFile.length * 30_000_000,
        percentOfTracks: ts.length ? (withFile.length / ts.length) * 100 : 0,
      },
      ...(withArtist ? { artist: s.artists.find((x) => x.id === a.artistId) } : {}),
    };
  }
  // MediaFileRepository.Builder + GetFilesByAlbum: TrackFile ⟕ Track ⟕ AlbumRelease WHERE Monitored.
  const onMonitored = (f) => s.tracks.some((t) => t.trackFileId === f.id && s.releases.find((r) => r.id === t._releaseId)?.monitored);
  const linked = (f) => s.tracks.some((t) => t.trackFileId === f.id);
  const detach = (fileId) => s.tracks.forEach((t) => t.trackFileId === fileId && (t.trackFileId = 0));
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
    fake.onRequest?.({ method: req.method, path: url.pathname, body });
    const p = url.pathname;
    const q = url.searchParams;
    let m;
    if (req.method === 'GET') {
      if (p === '/api/v1/system/status') return json(res, 200, { appName: 'Lidarr', version: '3.1.0.4875' });
      if (p === '/api/v1/config/mediamanagement') return json(res, 200, { id: 1, recycleBin: '/music/.recycle', recycleBinCleanupDays: 7, deleteEmptyFolders: false });
      if (p === '/api/v1/config/metadataprovider') return json(res, 200, { id: 1, metadataSource: '', writeAudioTags: 'no', scrubAudioTags: false });
      if (p === '/api/v1/artist') return json(res, 200, s.artists);
      if (p === '/api/v1/album') return json(res, 200, s.albums.map((a) => albumOut(a, false)));
      if ((m = /^\/api\/v1\/album\/(\d+)$/.exec(p))) {
        const a = s.albums.find((x) => x.id === Number(m[1]));
        return a ? json(res, 200, albumOut(a, true)) : json(res, 404, { message: 'NotFound' });
      }
      if (p === '/api/v1/track') {
        if (q.has('albumReleaseId')) return json(res, 200, s.tracks.filter((t) => t._releaseId === Number(q.get('albumReleaseId'))).map(trackOut));
        if (q.has('albumId')) return json(res, 200, tracksOfAlbum(Number(q.get('albumId'))).map(trackOut));
        if (q.has('artistId')) {
          const ids = s.albums.filter((a) => a.artistId === Number(q.get('artistId'))).map((a) => a.id);
          return json(res, 200, ids.flatMap((id) => tracksOfAlbum(id)).map(trackOut));
        }
        return json(res, 400, { message: 'One of artistId, albumId, albumReleaseId or trackIds must be provided' });
      }
      if (p === '/api/v1/trackfile') {
        const ids = q.getAll('albumId').map(Number);
        if (q.get('unmapped') === 'true') return json(res, 200, s.files.filter((f) => !linked(f)));
        if (q.has('artistId') && !ids.length) return json(res, 200, s.files.filter((f) => f.artistId === Number(q.get('artistId')) && onMonitored(f)));
        if (!ids.length) return json(res, 400, { message: 'artistId, albumId, trackFileIds or unmapped must be provided' });
        return json(res, 200, s.files.filter((f) => ids.includes(f.albumId) && onMonitored(f)));
      }
      if ((m = /^\/api\/v1\/trackfile\/(\d+)$/.exec(p))) {
        const f = s.files.find((x) => x.id === Number(m[1]));
        return f ? json(res, 200, f) : json(res, 404, undefined);
      }
      if ((m = /^\/api\/v1\/command\/(\d+)$/.exec(p))) {
        const c = s.commands.find((x) => x.id === Number(m[1]));
        return c ? json(res, 200, c) : json(res, 404, { message: 'NotFound' });
      }
    }
    if (req.method === 'POST' && p === '/api/v1/command') {
      const c = { id: nextCommand++, name: body.name, commandName: body.name, status: 'queued', body, priority: 'high', trigger: 'manual', queued: new Date().toISOString() };
      s.commands.push(c);
      if (body.name === 'ManualImport' && importStatus === 'completed') {
        const list = importSkipsLast ? body.files.slice(0, -1) : body.files;
        for (const f of body.files) {
          if (f.disableReleaseSwitching) s.albums.find((a) => a.id === f.albumId).anyReleaseOk = false;
          s.releases.filter((r) => r.albumId === f.albumId).forEach((r) => (r.monitored = r.id === f.albumReleaseId));
        }
        for (const f of list) {
          const old = s.files.find((x) => x.path === f.path);
          if (old) {
            s.files.splice(s.files.indexOf(old), 1);
            detach(old.id);
          }
          const nf = { ...(old ?? {}), id: nextFile++, albumId: f.albumId, path: f.path, quality: f.quality };
          s.files.push(nf);
          s.tracks.filter((t) => f.trackIds.includes(t.id)).forEach((t) => (t.trackFileId = nf.id));
        }
      }
      // Answers "queued" (as Lidarr does); the final status shows on GET /command/{id}.
      const answer = { ...c };
      c.status = importStatus;
      if (importStatus !== 'completed') c.message = 'Failed';
      return json(res, 201, answer);
    }
    if (req.method === 'DELETE' && (m = /^\/api\/v1\/trackfile\/(\d+)$/.exec(p))) {
      const id = Number(m[1]);
      if (fake.failDeletes) return json(res, 500, { message: 'Disk error' });
      const i = s.files.findIndex((f) => f.id === id);
      if (i < 0) return json(res, 404, { message: 'Track file not found' });
      s.files.splice(i, 1);
      detach(id);
      return json(res, 200, undefined);
    }
    json(res, 404, { message: 'NotFound' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const fake = { server, state: s, calls, url: `http://127.0.0.1:${server.address().port}` };
  fakes.push(fake);
  return fake;
}

function envFile(lines) {
  const dir = mkdtempSync(join(tmpdir(), 'drop-live-'));
  const path = join(dir, '.env');
  writeFileSync(path, lines.join('\n'));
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

const envFor = (fake, key = KEY) => envFile(['# Twuanflix', `LIDARR_URL="${fake.url}/"`, `LIDARR_API_KEY=${key}`]);
const writes = (fake) => fake.calls.filter((c) => c.method !== 'GET');
const fileIdsFor = (s, titles) => titles.map((t) => s.tracks.find((x) => x.title === t && x.trackFileId > 0).trackFileId);

test('the live title rule matches live qualifiers, not song names', () => {
  for (const t of [
    'Below (Live)',
    'Hardwired [Live]',
    'Ace of Spades (Live in Berlin)',
    'Start Me Up (Live at Wembley Stadium, 1982)',
    'Brown Sugar - Live at the Roundhouse / 1971',
    'Miss You - Live',
    'Whiskey Girl (2005 Live)',
    'Song (Bonus Track - Live at Rock am Ring)',
    'La Bamba (En Vivo)',
    'Tu Amor - en vivo',
    'Song (Live Version)',
    'Song - Live Version',
    'Iowa Live Version',
    'LIVE WIRE (LIVE)',
  ]) {
    assert.equal(isLiveTitle(t), true, `${t} should count as live`);
  }
  for (const t of ['Alive', 'Live Wire', 'Live Forever', 'Lives', 'Live and Let Die', "Long Live Rock 'n' Roll", 'Living on a Prayer', 'Olive', 'Deliver Us', 'Live Through This', 'Stay Alive (Remastered)', 'Live Wire (2011 Remaster)', 'Live to Win', 'We Live - Remastered', 'Liver', 'Alive (Album Version)', '']) {
    assert.equal(isLiveTitle(t), false, `${t} must not count as live`);
  }
});

test('list mode shows the plan and skip reasons, and changes nothing', async () => {
  const fake = await startFakeLidarr();
  const { code, out } = await run([], { env: envFor(fake) });
  assert.equal(code, 0, out);
  assert.deepEqual(writes(fake), [], 'list mode must not change anything');
  assert.match(out, /List only: nothing will be changed/);
  assert.match(out, /A song counts as live when its title has:\n\s+- a bracket that starts with Live/);

  assert.match(out, /Albums to change \(2\):/);
  assert.match(
    out,
    /1\. Beartooth — Below \(2018\)\n\s+Now:\s+"Below \(Deluxe\)", 4 tracks, CD, XW\n\s+Switch to: "Below", 2 tracks, CD, DE\n\s+Delete 2 live songs:\n\s+1-03  Below \(Live\)\n\s+1-04  Disease - Live at Rock am Ring\n\s+Studio songs lost: none \(keeps all 2\); matched by title: "The Last Riff"/,
  );
  assert.match(
    out,
    /2\. The Rolling Stones — Tattoo You \(2018\)\n\s+Now:\s+"Tattoo You" \(super deluxe\), 5 tracks, 2xCD, XE\n\s+Switch to: "Tattoo You", 3 tracks, CD, US\n\s+Delete 2 live songs:\n\s+2-01  Start Me Up \(Live at Wembley Stadium, 1982\)\n\s+2-02  Miss You - Live\n/,
  );
  assert.match(out, /Total: 2 albums, 4 live files to delete\./);
  assert.match(
    out,
    /Skipped, left as they are \(1\):\n\s+- The Rolling Stones — Sticky Fingers \(1 live song\): no edition without the live songs keeps all 3 studio tracks\. Closest: "Sticky Fingers" \(deluxe\), 3 tracks, CD, GB, which would lose "Brown Sugar \(Alternate Version\)"\./,
  );
  for (const t of ['Names', 'Concert Extras', 'Live Wire', 'Live Forever']) assert.doesNotMatch(out, new RegExp(`— ${t}\\b|  ${t}\\b`), `${t} must not be listed`);
  assert.match(out, /Deleted files go to Lidarr's Recycling Bin: \/music\/\.recycle/);
  assert.match(out, /run again with --apply/);
  assert.ok(!out.includes(KEY), 'the API key must never be printed');
  assert.ok(fake.calls.every((c) => c.key === KEY));
});

test('an album with no edition of exactly its studio songs is skipped with the reason', async () => {
  const fake = await startFakeLidarr();
  // Remove the near-miss edition: now nothing else has 3 tracks.
  fake.state.releases = fake.state.releases.filter((r) => r.id !== 303);
  const { code, out } = await run([], { env: envFor(fake) });
  assert.equal(code, 0, out);
  assert.match(out, /Sticky Fingers \(1 live song\): no edition without the live songs keeps all 3 studio tracks\. No other edition has exactly 3 tracks \(other editions have 2\)\./);
});

test('--apply without the right confirmation changes nothing', async () => {
  for (const input of ['', 'yes\n', 'apply 1 albums\n', 'apply albums\n', 'Apply 2 albums\n']) {
    const fake = await startFakeLidarr();
    const { code, out } = await run(['--apply'], { env: envFor(fake), input });
    assert.equal(code, 1, out);
    assert.match(out, /Type "apply 2 albums" to go ahead/);
    assert.match(out, /Cancelled\. Nothing was changed\./);
    assert.deepEqual(writes(fake), [], `input ${JSON.stringify(input)} must not change anything`);
  }
});

test('--apply with confirmation re-links studio files to the new edition, then deletes the live files', async () => {
  const fake = await startFakeLidarr();
  const s = fake.state;
  const liveBelow = fileIdsFor(s, ['Below (Live)', 'Disease - Live at Rock am Ring']);
  const liveTattoo = fileIdsFor(s, ['Start Me Up (Live at Wembley Stadium, 1982)', 'Miss You - Live']);
  const keptBelow = s.files.filter((f) => f.albumId === 10 && !liveBelow.includes(f.id)).map((f) => f.path);
  const keptTattoo = s.files.filter((f) => f.albumId === 20 && !liveTattoo.includes(f.id)).map((f) => f.path);
  const stickyBefore = JSON.stringify(s.files.filter((f) => f.albumId === 30));
  const target = (releaseId, title) => s.tracks.find((t) => t._releaseId === releaseId && t.title === title).id;

  const { code, out } = await run(['--apply'], { env: envFor(fake), input: 'apply 2 albums\n' });
  assert.equal(code, 0, out);

  // Exactly these writes, in this order: import album 10, delete its live files, then album 20.
  assert.deepEqual(
    writes(fake).map((c) => `${c.method} ${c.path}`),
    ['POST /api/v1/command', ...liveBelow.map((id) => `DELETE /api/v1/trackfile/${id}`), 'POST /api/v1/command', ...liveTattoo.map((id) => `DELETE /api/v1/trackfile/${id}`)],
  );
  const [first, second] = writes(fake).filter((c) => c.method === 'POST');
  assert.deepEqual(first.body, {
    name: 'ManualImport',
    importMode: 'auto',
    replaceExistingFiles: false,
    files: [
      { path: keptBelow[0], artistId: 1, albumId: 10, albumReleaseId: 105, trackIds: [target(105, 'Below')], quality: FLAC, releaseGroup: 'GRP', indexerFlags: 0, disableReleaseSwitching: true },
      { path: keptBelow[1], artistId: 1, albumId: 10, albumReleaseId: 105, trackIds: [target(105, 'The Last Riff')], quality: FLAC, releaseGroup: 'GRP', indexerFlags: 0, disableReleaseSwitching: true },
    ],
  });
  assert.equal(second.body.files.length, 3);
  assert.ok(second.body.files.every((f) => f.albumId === 20 && f.albumReleaseId === 202));
  assert.deepEqual(second.body.files.map((f) => f.path), keptTattoo);
  // The command status was polled before checking and deleting.
  const firstDelete = fake.calls.findIndex((c) => c.method === 'DELETE');
  assert.ok(fake.calls.slice(0, firstDelete).some((c) => c.method === 'GET' && c.path === '/api/v1/command/1'));

  // Never searches, rescans, edits or deletes albums, and leaves the skipped album alone.
  assert.ok(writes(fake).every((c) => c.method !== 'POST' || c.body.name === 'ManualImport'));
  assert.ok(!fake.calls.some((c) => c.method === 'PUT'));
  assert.ok(!fake.calls.some((c) => c.method === 'DELETE' && !c.path.startsWith('/api/v1/trackfile/')));
  assert.equal(JSON.stringify(s.files.filter((f) => f.albumId === 30)), stickyBefore);
  assert.equal(s.releases.find((r) => r.id === 301).monitored, true);

  // Afterwards: new edition selected, every song on it has its old file, live files gone.
  for (const [albumId, releaseId, kept] of [[10, 105, keptBelow], [20, 202, keptTattoo]]) {
    assert.equal(s.releases.find((r) => r.albumId === albumId && r.monitored).id, releaseId);
    const ts = s.tracks.filter((t) => t._releaseId === releaseId);
    assert.ok(ts.every((t) => t.trackFileId > 0));
    assert.deepEqual(s.files.filter((f) => f.albumId === albumId).map((f) => f.path).sort(), [...kept].sort());
    assert.equal(s.albums.find((a) => a.id === albumId).anyReleaseOk, false);
  }
  assert.ok(![...liveBelow, ...liveTattoo].some((id) => s.files.some((f) => f.id === id)));
  // Each live file was looked up by id (it's no longer under ?albumId= once the edition switched)
  // right before it was deleted, and no song on any edition still points at a deleted file.
  for (const id of [...liveBelow, ...liveTattoo]) {
    const del = fake.calls.findIndex((c) => c.method === 'DELETE' && c.path === `/api/v1/trackfile/${id}`);
    assert.equal(fake.calls[del - 1].path, `/api/v1/trackfile/${id}`, `file ${id} is re-read just before deleting`);
    assert.equal(fake.calls[del - 1].method, 'GET');
    assert.ok(!s.tracks.some((t) => t.trackFileId === id));
  }
  assert.match(out, /\[1\/2\] Done: Beartooth — Below — now "Below", 2 tracks, CD, DE; 2 live files deleted\./);
  assert.match(out, /Done: 2 albums switched and their live songs deleted/);
  assert.ok(!out.includes(KEY));
});

test('--apply stops at the first error and deletes nothing if the switch fails', async () => {
  const failed = await startFakeLidarr({ importStatus: 'failed' });
  let r = await run(['--apply'], { env: envFor(failed), input: 'apply 2 albums\n' });
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(writes(failed).map((c) => `${c.method} ${c.path}`), ['POST /api/v1/command']);
  assert.match(r.out, /\[1\/2\] FAILED: Beartooth — Below\n\s+Lidarr's Manual Import failed: Failed\. No files were deleted\./);
  assert.match(r.out, /Stopped at the first error\. 0 of 2 albums done; the rest were not touched\./);

  // The command "completes" but one studio file didn't link: still nothing deleted.
  const partial = await startFakeLidarr({ importSkipsLast: true });
  r = await run(['--apply'], { env: envFor(partial), input: 'apply 2 albums\n' });
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(writes(partial).map((c) => c.method), ['POST']);
  assert.match(r.out, /After switching, 1 song on the new edition has no file\. No files were deleted\./);
});

test('after the switch, Lidarr no longer lists the live files under ?albumId= (as in MediaFileRepository.GetFilesByAlbum)', async () => {
  const fake = await startFakeLidarr();
  fake.failDeletes = true;
  await run(['--apply'], { env: envFor(fake), input: 'apply 2 albums\n' });
  const live = fileIdsFor(fake.state, ['Below (Live)', 'Disease - Live at Rock am Ring']);
  const get = async (path) => (await fetch(`${fake.url}/api/v1${path}`, { headers: { 'X-Api-Key': KEY } })).json();
  const byAlbum = await get('/trackfile?albumId=10');
  assert.equal(byAlbum.length, 2);
  assert.ok(!byAlbum.some((f) => live.includes(f.id)));
  assert.deepEqual(await get('/trackfile?unmapped=true'), []);
  for (const id of live) assert.equal((await get(`/trackfile/${id}`)).albumId, 10);
});

/** Runs --apply with every DELETE failing: Below gets switched, its live files stay (as on the owner's server). */
async function interruptedRun() {
  const fake = await startFakeLidarr();
  const s = fake.state;
  const liveBelow = fileIdsFor(s, ['Below (Live)', 'Disease - Live at Rock am Ring']);
  const livePaths = liveBelow.map((id) => s.files.find((f) => f.id === id).path);
  fake.failDeletes = true;
  const r = await run(['--apply'], { env: envFor(fake), input: 'apply 2 albums\n' });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /\[1\/2\] FAILED: Beartooth — Below\n\s+Lidarr answered 500 to DELETE/);
  assert.equal(s.releases.find((x) => x.albumId === 10 && x.monitored).id, 105);
  assert.ok(liveBelow.every((id) => s.files.some((f) => f.id === id)));
  fake.failDeletes = false;
  fake.calls.length = 0;
  return { fake, s, liveBelow, livePaths };
}

test('a leftover album from an interrupted run is listed, then cleaned with --apply; nothing else is deleted', async () => {
  const { fake, s, liveBelow, livePaths } = await interruptedRun();
  // Decoys that must never be deleted: a studio file still linked to Below's old edition, and a file
  // linked to a live-titled song on another of Below's editions but recorded under another album.
  s.files.push({ ...s.files[0], id: 7001, albumId: 10, path: '/music/Beartooth/Below/old Below.flac' });
  s.tracks.find((t) => t._releaseId === 101 && t.title === 'Below').trackFileId = 7001;
  s.files.push({ ...s.files[0], id: 7002, albumId: 30, path: '/music/Elsewhere/Below (Live).flac' });
  s.tracks.find((t) => t._releaseId === 104 && t.title === 'Below (Live)').trackFileId = 7002;
  const liveTattoo = fileIdsFor(s, ['Start Me Up (Live at Wembley Stadium, 1982)', 'Miss You - Live']);

  const list = await run([], { env: envFor(fake) });
  assert.equal(list.code, 0, list.out);
  assert.deepEqual(writes(fake), []);
  assert.match(
    list.out,
    new RegExp(
      `Left over from an earlier run \\(1\\): these albums are already on the right edition, but some live files from the old one are still there\\.\\n\\n` +
        `\\s+1\\. Beartooth — Below \\(2018\\)\\n\\s+Now:\\s+"Below", 2 tracks, CD, DE \\(complete\\)\\n\\s+Delete 2 leftover live files:\\n` +
        `\\s+1-03  Below \\(Live\\)  \\[${livePaths[0].replace(/[()]/g, '\\$&')}\\]\\n\\s+1-04  Disease - Live at Rock am Ring  \\[${livePaths[1].replace(/[()]/g, '\\$&')}\\]\\n` +
        `\\s+Left alone: 2 other files still linked to another edition \\(not live, or not filed under this album\\)\\.`,
    ),
  );
  assert.match(list.out, /Leftovers: 1 album, 2 live files to delete\./);
  assert.match(list.out, /Albums to change \(1\):\n\n\s+1\. The Rolling Stones — Tattoo You/);
  assert.doesNotMatch(list.out, /Albums to change[\s\S]*Beartooth — Below/);

  const r = await run(['--apply'], { env: envFor(fake), input: 'apply 2 albums\n' });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Type "apply 2 albums" to go ahead/);
  assert.match(r.out, /First this deletes the leftover live files listed above/);
  assert.deepEqual(
    writes(fake).map((c) => `${c.method} ${c.path}`),
    [...liveBelow.map((id) => `DELETE /api/v1/trackfile/${id}`), 'POST /api/v1/command', ...liveTattoo.map((id) => `DELETE /api/v1/trackfile/${id}`)],
  );
  assert.ok(s.files.some((f) => f.id === 7001) && s.files.some((f) => f.id === 7002), 'decoys stay');
  assert.match(r.out, /\[1\/2\] Done: Beartooth — Below — 2 leftover live files deleted\./);
  assert.match(r.out, /\[2\/2\] Done: The Rolling Stones — Tattoo You — now "Tattoo You", 3 tracks, CD, US; 2 live files deleted\./);
  assert.match(r.out, /Done: 1 album switched and their live songs deleted; leftovers cleaned up on 1 album\./);

  // Nothing left to do afterwards.
  fake.calls.length = 0;
  const again = await run([], { env: envFor(fake) });
  assert.doesNotMatch(again.out, /Left over from an earlier run/);
  assert.match(again.out, /No albums with live songs on disk found|Albums to change \(0\)|Skipped, left as they are/);
  assert.doesNotMatch(again.out, /run again with --apply/);
});

test('a leftover that changed between the list and the confirmation is not deleted', async () => {
  const { fake, s, liveBelow } = await interruptedRun();
  // Right as --apply starts re-checking Below, one of its leftover files moves.
  fake.onRequest = ({ method, path }) => {
    if (method === 'GET' && path === '/api/v1/album/10') s.files.find((f) => f.id === liveBelow[1]).path = '/music/Beartooth/Below/moved.flac';
  };
  const r = await run(['--apply'], { env: envFor(fake), input: 'apply 2 albums\n' });
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(writes(fake), []);
  assert.match(r.out, /\[1\/2\] FAILED: Beartooth — Below\n\s+The album changed in Lidarr since the list was made, so it was left alone\./);
});

test('leftovers on an album whose new edition is incomplete are left alone', async () => {
  const { fake, s } = await interruptedRun();
  const kept = s.tracks.find((t) => t._releaseId === 105 && t.title === 'Below');
  s.files = s.files.filter((f) => f.id !== kept.trackFileId);
  kept.trackFileId = 0;
  const liveTattoo = fileIdsFor(s, ['Start Me Up (Live at Wembley Stadium, 1982)', 'Miss You - Live']);
  const r = await run(['--apply'], { env: envFor(fake), input: 'apply 1 album\n' });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Leftovers not touched \(1\):\n\s+- Beartooth — Below: its selected edition isn't complete \(1 of 2 songs have files\), so its 2 leftover live files were left alone\./);
  assert.deepEqual(
    writes(fake).map((c) => `${c.method} ${c.path}`),
    ['POST /api/v1/command', ...liveTattoo.map((id) => `DELETE /api/v1/trackfile/${id}`)],
    'only Tattoo You is changed',
  );
});

test('a live file whose record vanished after the switch is reported with its path; the rest still runs', async () => {
  const fake = await startFakeLidarr();
  const s = fake.state;
  const [gone, other] = fileIdsFor(s, ['Below (Live)', 'Disease - Live at Rock am Ring']);
  const gonePath = s.files.find((f) => f.id === gone).path;
  fake.onRequest = ({ method, path }) => {
    if (method === 'GET' && path === '/api/v1/command/1') s.files = s.files.filter((f) => f.id !== gone);
  };
  const r = await run(['--apply'], { env: envFor(fake), input: 'apply 2 albums\n' });
  assert.equal(r.code, 0, r.out);
  assert.ok(!writes(fake).some((c) => c.path === `/api/v1/trackfile/${gone}`));
  assert.ok(writes(fake).some((c) => c.method === 'DELETE' && c.path === `/api/v1/trackfile/${other}`));
  assert.match(r.out, /\[1\/2\] Done: Beartooth — Below — now "Below", 2 tracks, CD, DE; 1 live file deleted; 1 more had already gone from Lidarr \(see below\)\./);
  assert.match(r.out, new RegExp(`Lidarr no longer had a record for 1 live file[\\s\\S]*Beartooth — Below: ${gonePath.replace(/[()]/g, '\\$&')}`));
});

test('a planned live file that changed after the switch stops the run before deleting it', async () => {
  const fake = await startFakeLidarr();
  const s = fake.state;
  const [first] = fileIdsFor(s, ['Below (Live)']);
  fake.onRequest = ({ method, path }) => {
    if (method === 'GET' && path === '/api/v1/command/1') s.files.find((f) => f.id === first).path = '/music/Beartooth/Below/other.flac';
  };
  const r = await run(['--apply'], { env: envFor(fake), input: 'apply 2 albums\n' });
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(writes(fake).map((c) => c.method), ['POST']);
  assert.match(r.out, new RegExp(`Live file #${first} changed in Lidarr \\(now /music/Beartooth/Below/other\\.flac\\); stopped before deleting it\\. The edition is already switched; run the tool again`));
});

test('a wrong API key gives a plain message', async () => {
  const fake = await startFakeLidarr();
  const bad = await run([], { env: envFor(fake, 'wrong-key-5678') });
  assert.equal(bad.code, 1);
  assert.match(bad.out, /Lidarr refused the API key/);
  assert.ok(!bad.out.includes('wrong-key-5678'));
});
