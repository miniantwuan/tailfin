// tools/lidarr/redownload-damaged.mjs against its own small fake Lidarr. Response shapes follow Lidarr's
// v1 API (Lidarr/Lidarr develop 0da1454 and v3.1.0.4875, src/Lidarr.Api.V1): Artist/ArtistResource.cs,
// Albums/AlbumResource.cs, Albums/AlbumReleaseResource.cs, TrackFiles/TrackFileResource.cs,
// History/HistoryResource.cs (+ data keys from NzbDrone.Core/History/EntityHistoryService.cs, camelCased by
// STJson's DictionaryKeyPolicy), Blocklist/BlocklistResource.cs, Commands/CommandResource.cs,
// Config/DownloadClientConfigResource.cs, Http/PagingResource.cs.
// The fake's POST /history/failed/{id} mimics FailedDownloadService.MarkAsFailed + BlocklistService +
// RedownloadFailedDownloadService: every album grabbed under the download id is blocklisted, and with
// autoRedownloadFailed on, Lidarr itself queues AlbumSearch (or ArtistSearch for a whole artist).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '../../tools/lidarr/redownload-damaged.mjs');
const { parseDamagedList, mapPath, parsePathMap } = await import(SCRIPT);
const KEY = 'secret-lidarr-key-1234';
const FLAC = { quality: { id: 6, name: 'FLAC' }, revision: { version: 1, real: 0, isRepack: false } };
const ROOT = '/mediapool/music';

const artist = (id, artistName, monitored = true) => ({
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
  monitored,
  monitorNewItems: 'all',
  rootFolderPath: ROOT,
  genres: [],
  cleanName: artistName.toLowerCase().replace(/\W/g, ''),
  sortName: artistName.toLowerCase(),
  tags: [],
  added: '2024-01-01T00:00:00Z',
  ratings: { votes: 0, value: 0 },
  statistics: { albumCount: 1, trackFileCount: 0, trackCount: 0, totalTrackCount: 0, sizeOnDisk: 0, percentOfTracks: 0 },
});

function fixture() {
  const artists = [artist(1, 'Band X'), artist(2, 'Eminem'), artist(3, 'Point North', false), artist(4, 'Other Artist')];
  const albums = [];
  const files = [];
  const history = [];
  let fileId = 500;
  let historyId = 1;
  const addHistory = (h) => {
    const item = { id: historyId++, trackId: 0, quality: FLAC, customFormats: [], customFormatScore: 0, qualityCutoffNotMet: false, downloadId: null, data: {}, ...h };
    history.push(item);
    return item;
  };

  function addAlbum(id, artistId, title, year, { monitored = true, songs = 3 } = {}) {
    const ar = artists.find((a) => a.id === artistId);
    albums.push({
      id,
      title,
      disambiguation: '',
      overview: '',
      artistId,
      foreignAlbumId: `a${id}`,
      monitored,
      anyReleaseOk: true,
      profileId: 1,
      duration: 1000,
      albumType: 'Album',
      secondaryTypes: [],
      mediumCount: 1,
      ratings: { votes: 0, value: 0 },
      releaseDate: `${year}-03-06T00:00:00Z`,
      releases: [
        { id: id * 10, albumId: id, foreignReleaseId: `r${id}`, title, status: 'Official', duration: 1000, trackCount: songs, media: [{ mediumNumber: 1, mediumName: '', mediumFormat: 'Digital Media' }], mediumCount: 1, disambiguation: '', country: ['XW'], label: ['Label'], format: 'Digital Media', monitored: true },
        { id: id * 10 + 1, albumId: id, foreignReleaseId: `r${id}b`, title, status: 'Official', duration: 1000, trackCount: songs, media: [{ mediumNumber: 1, mediumName: '', mediumFormat: 'CD' }], mediumCount: 1, disambiguation: '', country: ['US'], label: ['Label'], format: 'CD', monitored: false },
      ],
      genres: [],
      media: [{ mediumNumber: 1, mediumName: '', mediumFormat: 'Digital Media' }],
      images: [],
      links: [],
      _songs: songs,
    });
    const out = [];
    for (let n = 1; n <= songs; n++) {
      const f = {
        id: fileId++,
        artistId,
        albumId: id,
        path: `${ar.path}/${title} (${year})/${ar.artistName} - ${title} - ${String(n).padStart(2, '0')} - Song ${n}.flac`,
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
      out.push(f);
    }
    return out;
  }

  const grab = (albumId, artistId, downloadId, sourceTitle, date, extra = {}) =>
    addHistory({
      albumId,
      artistId,
      eventType: 'grabbed',
      date,
      downloadId,
      sourceTitle,
      data: { indexer: 'MyIndexer (Prowlarr)', nzbInfoUrl: '', releaseGroup: 'GRP', age: '0', ageHours: '1', ageMinutes: '60', publishedDate: '2024-01-01T00:00:00Z', downloadClient: 'qBittorrent', size: '300000000', downloadUrl: '', guid: 'g', protocol: '2', downloadForced: 'False', customFormatScore: '0', releaseSource: 'Search', indexerFlags: '0', torrentInfoHash: downloadId, ...extra },
    });
  const imported = (f, downloadId, date, { fileIdOverride } = {}) =>
    addHistory({ albumId: f.albumId, artistId: f.artistId, trackId: f.id, eventType: 'trackFileImported', date, downloadId, sourceTitle: 'Song', data: { fileId: String(fileIdOverride ?? f.id), droppedPath: `/downloads/${f.id}.flac`, importedPath: f.path, downloadClient: 'qBittorrent', releaseGroup: 'GRP', size: '30000000', indexerFlags: '0' } });

  // Band X — Album Three: 1 of 2 songs damaged; grabbed as one download with Album Four (a 2-album pack).
  const three = addAlbum(30, 1, 'Album Three', 2019, { songs: 2 });
  const four = addAlbum(31, 1, 'Album Four', 2019, { songs: 2 });
  grab(30, 1, 'DL30', 'Band X - Album Three + Album Four (2019) [FLAC]', '2024-02-01T10:00:00Z');
  grab(31, 1, 'DL30', 'Band X - Album Three + Album Four (2019) [FLAC]', '2024-02-01T10:00:00Z');
  for (const f of [...three, ...four]) imported(f, 'DL30', '2024-02-01T11:00:00Z');

  // Eminem: 2 of 3 damaged, album unmonitored, imported by hand (no download id, no grab).
  const slim = addAlbum(20, 2, 'The Death of Slim Shady (Coup de Grâce)', 2024, { monitored: false });
  for (const f of slim) imported(f, null, '2024-08-01T00:00:00Z');

  // Point North: every song damaged. An older grab failed; the files came from DL10. The import records
  // carry old file ids (files were re-read since), so they match by path.
  const pn = addAlbum(10, 3, 'Brand New Vision', 2020);
  grab(10, 3, 'DLOLD', 'Point North - Brand New Vision (2020) [MP3]', '2024-03-01T00:00:00Z');
  addHistory({ albumId: 10, artistId: 3, eventType: 'downloadFailed', date: '2024-03-01T01:00:00Z', downloadId: 'DLOLD', sourceTitle: 'Point North - Brand New Vision (2020) [MP3]', data: { message: 'Failed' } });
  const g10 = grab(10, 3, 'DL10', 'Point North - Brand New Vision (2020) [FLAC 16-44]', '2024-03-02T00:00:00Z');
  for (const f of pn) imported(f, 'DL10', '2024-03-02T01:00:00Z', { fileIdOverride: f.id + 9000 });
  addHistory({ albumId: 10, artistId: 3, eventType: 'downloadImported', date: '2024-03-02T01:00:01Z', downloadId: 'DL10', sourceTitle: 'Point North - Brand New Vision (2020) [FLAC 16-44]', data: {} });

  // Not damaged: never touched.
  addAlbum(40, 4, 'Untouched', 2010, { songs: 1 });

  const unmapped = [{ id: 900, albumId: 0, path: `${ROOT}/Band X/Loose/song.mp3`, size: 1, dateAdded: '2024-01-01T00:00:00Z', quality: FLAC, qualityWeight: 1001, mediaInfo: {} }];
  return { artists, albums, files, history, unmapped, commands: [], blocklist: [], ids: { g10: g10.id, g30: history.find((h) => h.downloadId === 'DL30' && h.albumId === 30 && h.eventType === 'grabbed').id } };
}

/** check-audio.sh's report format, with the beets LXC's /music paths. */
function damagedList(s, root = '/music') {
  const p = (albumId, n) => s.files.filter((f) => f.albumId === albumId)[n].path.replace(ROOT, root);
  const songs = [
    `${p(30, 0)}  <-  ${p(30, 0)}: *** Got error code 0:FLAC__STREAM_DECODER_ERROR_STATUS_LOST_SYNC`,
    `${p(20, 0)}  <-  [mp3float @ 0x55] invalid new backstep -1`,
    `${p(20, 2)}  <-  [mp3float @ 0x55] Header missing`,
    ...[0, 1, 2].map((n) => `${p(10, n)}  <-  ERROR while decoding data, state = FLAC__STREAM_DECODER_READ_FRAME`),
    `${root}/Unknown Artist/Song.flac  <-  LOST_SYNC`,
    `${root}/Point North/Brand New Vision (2020)/Point North - Bonus.flac  <-  LOST_SYNC`,
    `${root}/Band X/Loose/song.mp3  <-  Invalid data found when processing input`,
  ];
  return ['Twuanflix audio check, Sat Nov  7 10:00:00 UTC 2026', 'Songs checked: 4000', 'Damaged songs: 9', '', 'Albums with damaged songs (damaged / total in folder):', `  3 / 3  ${root}/Point North/Brand New Vision (2020)`, '', 'Damaged songs:', ...songs, songs[0], ''].join('\n');
}

const fakes = [];
after(() => fakes.forEach((f) => f.server.close()));

/**
 * A fake Lidarr v1 API. Options: autoRedownloadFailed; failOn ("METHOD /path", answers 500 once);
 * searchStatus (how searches end); grabbed (reports downloaded per search).
 */
async function startFakeLidarr({ autoRedownloadFailed = false, failOn = null, searchStatus = 'completed', grabbed = 1 } = {}) {
  const s = fixture();
  const calls = [];
  let nextCommand = 1;
  let nextBlock = 1;
  let failed = false;

  const albumOut = (a, withArtist) => {
    const { _songs, ...rest } = a;
    const have = s.files.filter((f) => f.albumId === a.id).length;
    return {
      ...rest,
      statistics: { trackFileCount: have, trackCount: _songs, totalTrackCount: _songs, sizeOnDisk: have * 30_000_000, percentOfTracks: (have / _songs) * 100 },
      ...(withArtist ? { artist: s.artists.find((x) => x.id === a.artistId) } : {}),
    };
  };
  const paged = (records, q) => ({ page: Number(q.get('page') ?? 1), pageSize: Number(q.get('pageSize') ?? 10), sortKey: q.get('sortKey') ?? 'date', sortDirection: q.get('sortDirection') ?? 'descending', totalRecords: records.length, records });
  const pushCommand = (name, body, trigger) => {
    const existing = s.commands.find((c) => c.name === name && ['queued', 'started'].includes(c.status) && JSON.stringify(c.body.albumIds) === JSON.stringify(body.albumIds) && c.body.artistId === body.artistId);
    if (existing) return existing;
    const c = {
      id: nextCommand++,
      name,
      commandName: name.replace(/([a-z])([A-Z])/g, '$1 $2'),
      body: { sendUpdatesToClient: true, updateScheduledTask: true, requiresDiskAccess: false, isExclusive: false, isTypeExclusive: false, isLongRunning: false, name, trigger, suppressMessages: false, ...body },
      priority: 'normal',
      status: 'queued',
      result: 'unknown',
      queued: new Date().toISOString(),
      trigger,
      sendUpdatesToClient: true,
      updateScheduledTask: true,
    };
    s.commands.push(c);
    return c;
  };
  const finish = (c) => {
    if (c.status !== 'queued' || !/Search$/.test(c.name)) return;
    c.status = searchStatus;
    c.started = c.ended = new Date().toISOString();
    c.message = searchStatus === 'completed' ? `Album search completed. ${grabbed} reports downloaded.` : 'Failed';
    c.result = searchStatus === 'completed' ? 'successful' : 'unsuccessful';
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
    if (failOn && !failed && `${req.method} ${p}` === failOn) {
      failed = true;
      return json(res, 500, { message: 'Unable to delete track file' });
    }
    let m;
    if (req.method === 'GET') {
      if (p === '/api/v1/system/status') return json(res, 200, { appName: 'Lidarr', version: '3.1.0.4875' });
      if (p === '/api/v1/config/mediamanagement') return json(res, 200, { id: 1, recycleBin: '/mediapool/.recycle', recycleBinCleanupDays: 7, deleteEmptyFolders: false });
      if (p === '/api/v1/config/downloadclient') return json(res, 200, { id: 1, downloadClientWorkingFolders: '_UNPACK_|_FAILED_', enableCompletedDownloadHandling: true, autoRedownloadFailed, autoRedownloadFailedFromInteractiveSearch: true });
      if (p === '/api/v1/artist') return json(res, 200, s.artists);
      if ((m = /^\/api\/v1\/album\/(\d+)$/.exec(p))) {
        const a = s.albums.find((x) => x.id === Number(m[1]));
        return a ? json(res, 200, albumOut(a, true)) : json(res, 404, { message: 'NotFound' });
      }
      if (p === '/api/v1/trackfile') {
        if (q.get('unmapped') === 'true') return json(res, 200, s.unmapped);
        const ids = q.getAll('albumId').map(Number);
        if (ids.length) return json(res, 200, s.files.filter((f) => ids.includes(f.albumId)));
        if (q.has('artistId')) return json(res, 200, s.files.filter((f) => f.artistId === Number(q.get('artistId'))));
        return json(res, 400, { message: 'artistId, albumId, trackFileIds or unmapped must be provided' });
      }
      if (p === '/api/v1/history/artist') {
        const albumId = q.has('albumId') ? Number(q.get('albumId')) : null;
        return json(res, 200, s.history.filter((h) => h.artistId === Number(q.get('artistId')) && (albumId === null || h.albumId === albumId)));
      }
      if (p === '/api/v1/history') {
        const types = q.getAll('eventType').map(Number);
        const names = { 1: 'grabbed', 3: 'trackFileImported', 4: 'downloadFailed', 8: 'downloadImported' };
        const rows = s.history
          .filter((h) => (!q.has('downloadId') || h.downloadId === q.get('downloadId')) && (!types.length || types.some((t) => names[t] === h.eventType)))
          .sort((a, b) => b.date.localeCompare(a.date));
        return json(res, 200, paged(rows, q));
      }
      if (p === '/api/v1/blocklist') return json(res, 200, paged([...s.blocklist].reverse(), q));
      if (p === '/api/v1/command') return json(res, 200, s.commands);
      if ((m = /^\/api\/v1\/command\/(\d+)$/.exec(p))) {
        const c = s.commands.find((x) => x.id === Number(m[1]));
        if (!c) return json(res, 404, { message: 'NotFound' });
        finish(c);
        return json(res, 200, c);
      }
    }
    if (req.method === 'DELETE' && p === '/api/v1/trackfile/bulk') {
      s.files = s.files.filter((f) => !body.trackFileIds.includes(f.id));
      return json(res, 200, {});
    }
    if (req.method === 'PUT' && p === '/api/v1/album/monitor') {
      s.albums.filter((a) => body.albumIds.includes(a.id)).forEach((a) => (a.monitored = body.monitored));
      return json(res, 202, s.albums.filter((a) => body.albumIds.includes(a.id)).map((a) => albumOut(a, false)));
    }
    if (req.method === 'POST' && (m = /^\/api\/v1\/history\/failed\/(\d+)$/.exec(p))) {
      const h = s.history.find((x) => x.id === Number(m[1]));
      const grabs = h.downloadId ? s.history.filter((x) => x.eventType === 'grabbed' && x.downloadId === h.downloadId) : [];
      const albumIds = h.downloadId ? [...new Set(grabs.map((x) => x.albumId))] : [h.albumId];
      s.blocklist.push({ id: nextBlock++, artistId: h.artistId, albumIds, sourceTitle: h.sourceTitle, quality: h.quality, customFormats: [], date: new Date().toISOString(), protocol: 'torrent', indexer: h.data.indexer, message: 'Manually marked as failed' });
      for (const albumId of albumIds) s.history.push({ ...h, id: s.history.length + 1000, albumId, eventType: 'downloadFailed', date: new Date().toISOString() });
      if (autoRedownloadFailed) {
        const ofArtist = s.albums.filter((a) => a.artistId === h.artistId).length;
        if (albumIds.length === 1) pushCommand('AlbumSearch', { albumIds }, 'unspecified');
        else if (albumIds.length === ofArtist) pushCommand('ArtistSearch', { artistId: h.artistId }, 'unspecified');
        else pushCommand('AlbumSearch', { albumIds }, 'unspecified');
      }
      return json(res, 200, {});
    }
    if (req.method === 'POST' && p === '/api/v1/command') {
      const { name, ...rest } = body;
      const c = pushCommand(name, rest, 'manual');
      return json(res, 201, { ...c });
    }
    json(res, 404, { message: 'NotFound' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const fake = { server, state: s, calls, url: `http://127.0.0.1:${server.address().port}` };
  fakes.push(fake);
  return fake;
}

const tmp = () => mkdtempSync(join(tmpdir(), 'redownload-'));
function envFor(fake, key = KEY) {
  const path = join(tmp(), '.env');
  writeFileSync(path, ['# Twuanflix', `LIDARR_URL="${fake.url}/"`, `LIDARR_API_KEY=${key}`].join('\n'));
  return path;
}
function listFor(fake, root) {
  const path = join(tmp(), 'audio-damaged.txt');
  writeFileSync(path, damagedList(fake.state, root));
  return path;
}

function run(args, { env, input } = {}) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env: { ...process.env, TWUANFLIX_ENV_FILE: env, TWUANFLIX_POLL_MS: '5', TWUANFLIX_SEARCH_GAP_MS: '0' } });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolveRun({ code, out }));
    if (input !== undefined) child.stdin.write(input);
    child.stdin.end();
  });
}

const writes = (fake) => fake.calls.filter((c) => c.method !== 'GET');
const fileIds = (s, albumId) => s.files.filter((f) => f.albumId === albumId).map((f) => f.id);
const summary = (fake) => writes(fake).map((c) => `${c.method} ${c.path}${c.body?.name ? ` ${c.body.name} ${JSON.stringify(c.body.albumIds)}` : ''}`);

test('parses the damaged list and maps paths', () => {
  const { songs, ignored } = parseDamagedList('Header line\n  3 / 3  /music/A/B\n/music/A/B/01 x  y.flac  <-  LOST_SYNC  <-  odd\n/music/A/B/01 x  y.flac  <-  again\n\n');
  assert.deepEqual(songs, [{ path: '/music/A/B/01 x  y.flac', error: 'LOST_SYNC  <-  odd' }]);
  assert.equal(ignored, 2);
  const maps = [parsePathMap('/music=/mediapool/music/'), parsePathMap('/music/Special=/elsewhere')];
  assert.equal(mapPath('/music/A/x.flac', maps), '/mediapool/music/A/x.flac');
  assert.equal(mapPath('/music/Special/x.flac', maps), '/elsewhere/x.flac');
  assert.equal(mapPath('/musicals/x.flac', maps), '/musicals/x.flac');
  assert.throws(() => parsePathMap('music:/mediapool'), /--path-map should look like/);
});

test('list mode groups damaged songs by album, reports untracked paths, and changes nothing', async () => {
  const fake = await startFakeLidarr();
  const { code, out } = await run([listFor(fake)], { env: envFor(fake) });
  assert.equal(code, 0, out);
  assert.deepEqual(writes(fake), [], 'list mode must not change anything');
  assert.match(out, /List only: nothing will be changed/);
  assert.match(out, /Read 9 damaged songs from .*audio-damaged\.txt \(\d+ other lines ignored\)\./);
  assert.match(out, /Paths: \/music → \/mediapool\/music/);
  assert.match(out, /Albums to re-download \(3\):/);
  assert.match(
    out,
    /1\. Band X — Album Three \(2019\)\n\s+Damaged:\s+1 of 2 songs on disk \(album has 2 tracks\)\n\s+Edition:\s+"Album Three", 2 tracks, Digital Media, XW\n\s+From:\s+"Band X - Album Three \+ Album Four \(2019\) \[FLAC\]" \(MyIndexer \(Prowlarr\), grabbed 2024-02-01\)\n\s+Plan:\s+delete all 2 files, then blocklist that release, then search for this album\n\s+Note: that download also covered 1 other album/,
  );
  assert.match(
    out,
    /2\. Eminem — The Death of Slim Shady \(Coup de Grâce\) \(2024\)\n\s+Damaged:\s+2 of 3 songs on disk.*\n.*\n\s+From:\s+unknown: Lidarr's history shows these files were imported without a download \(manual or disk import\), so there's nothing to blocklist\n\s+Plan:\s+delete all 3 files, then monitor the album \(unmonitored now\), then search for this album/,
  );
  // The files' grab is DL10 (matched by path), not the older failed grab.
  assert.match(out, /3\. Point North — Brand New Vision \(2020\)\n\s+Damaged:\s+3 of 3 songs.*\n.*\n\s+From:\s+"Point North - Brand New Vision \(2020\) \[FLAC 16-44\]"/);
  assert.match(out, /Note: Point North is unmonitored in Lidarr \(left as is\)\./);
  assert.match(out, /Total: 3 albums, 6 damaged songs, 8 files to delete and download again\./);
  assert.match(out, /Not in Lidarr, left alone \(3\):/);
  assert.match(out, /\/mediapool\/music\/Unknown Artist\/Song\.flac\n\s+not inside any artist folder Lidarr knows/);
  assert.match(out, /Point North - Bonus\.flac\n\s+inside Point North's folder, but Lidarr has no track file for it/);
  assert.match(out, /Loose\/song\.mp3\n\s+Lidarr sees the file but hasn't matched it to an album/);
  assert.match(out, /Deleted files go to Lidarr's Recycling Bin: \/mediapool\/\.recycle/);
  assert.match(out, /"Redownload Failed" is off/);
  assert.doesNotMatch(out, /Untouched|Album Four \(2019\)\n/);
  assert.match(out, /run again with --apply/);
  assert.ok(!out.includes(KEY), 'the API key must never be printed');
  assert.ok(fake.calls.every((c) => c.key === KEY));
  // Efficient lookups: track files once per artist involved, not per song.
  assert.deepEqual(fake.calls.filter((c) => c.path === '/api/v1/trackfile' && c.query.artistId).map((c) => c.query.artistId).sort(), ['1', '2', '3']);
});

test('a custom --path-map is used, and a wrong one is explained', async () => {
  const fake = await startFakeLidarr();
  let r = await run([listFor(fake, '/srv/tunes'), '--path-map', '/srv/tunes=/mediapool/music'], { env: envFor(fake) });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Albums to re-download \(3\):/);
  r = await run([listFor(fake, '/srv/tunes')], { env: envFor(fake) });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /None of the damaged songs belong to an album in Lidarr\./);
  assert.match(r.out, /Check --path-map \(now \/music=\/mediapool\/music\)/);
  assert.deepEqual(writes(fake), []);
});

test('--apply without the right confirmation changes nothing', async () => {
  for (const input of ['', 'yes\n', 'redownload 2 albums\n', 'Redownload 3 albums\n']) {
    const fake = await startFakeLidarr();
    const { code, out } = await run([listFor(fake), '--apply'], { env: envFor(fake), input });
    assert.equal(code, 1, out);
    assert.match(out, /Type "redownload 3 albums" to go ahead/);
    assert.match(out, /Cancelled\. Nothing was changed\./);
    assert.deepEqual(writes(fake), [], `input ${JSON.stringify(input)} must not change anything`);
  }
});

test('--apply deletes, then blocklists, then searches each album in order, with the right ids', async () => {
  const fake = await startFakeLidarr();
  const s = fake.state;
  const ids = { 30: fileIds(s, 30), 20: fileIds(s, 20), 10: fileIds(s, 10) };
  const untouched = JSON.stringify(s.files.filter((f) => [31, 40].includes(f.albumId)));
  const { code, out } = await run([listFor(fake), '--apply'], { env: envFor(fake), input: 'redownload 3 albums\n' });
  assert.equal(code, 0, out);

  assert.deepEqual(summary(fake), [
    'DELETE /api/v1/trackfile/bulk',
    `POST /api/v1/history/failed/${s.ids.g30}`,
    'POST /api/v1/command AlbumSearch [30]',
    'DELETE /api/v1/trackfile/bulk',
    'PUT /api/v1/album/monitor',
    'POST /api/v1/command AlbumSearch [20]',
    'DELETE /api/v1/trackfile/bulk',
    `POST /api/v1/history/failed/${s.ids.g10}`,
    'POST /api/v1/command AlbumSearch [10]',
  ]);
  const w = writes(fake);
  assert.deepEqual(w.filter((c) => c.method === 'DELETE').map((c) => c.body), [{ trackFileIds: ids[30] }, { trackFileIds: ids[20] }, { trackFileIds: ids[10] }]);
  assert.deepEqual(w.find((c) => c.method === 'PUT').body, { albumIds: [20], monitored: true });
  for (const c of w.filter((x) => x.path === '/api/v1/command')) assert.deepEqual(Object.keys(c.body).sort(), ['albumIds', 'name']);
  // Each album was checked empty after deleting, before blocklisting/searching.
  const i = fake.calls.findIndex((c) => c.method === 'DELETE');
  assert.ok(fake.calls.slice(i + 1).findIndex((c) => c.path === '/api/v1/trackfile' && c.query.albumId === '30') < fake.calls.slice(i + 1).findIndex((c) => c.method === 'POST'));
  // Each search finished before the next album was touched (one search at a time).
  const secondDelete = fake.calls.findIndex((c, n) => n > i && c.method === 'DELETE');
  assert.ok(fake.calls.slice(i, secondDelete).some((c) => c.path === '/api/v1/command/1'));

  // Results: files gone, album 20 monitored, two blocklist entries (DL30 covers albums 30 and 31).
  assert.deepEqual([...fileIds(s, 30), ...fileIds(s, 20), ...fileIds(s, 10)], []);
  assert.equal(s.albums.find((a) => a.id === 20).monitored, true);
  assert.deepEqual(s.blocklist.map((b) => [b.sourceTitle, b.albumIds]), [
    ['Band X - Album Three + Album Four (2019) [FLAC]', [30, 31]],
    ['Point North - Brand New Vision (2020) [FLAC 16-44]', [10]],
  ]);
  // Never touched: other albums' files, artists, the artist's monitoring.
  assert.equal(JSON.stringify(s.files.filter((f) => [31, 40].includes(f.albumId))), untouched);
  assert.ok(!fake.calls.some((c) => c.method === 'DELETE' && c.path !== '/api/v1/trackfile/bulk'));
  assert.ok(!fake.calls.some((c) => c.path.startsWith('/api/v1/artist') && c.method !== 'GET'));
  assert.equal(s.artists.find((a) => a.id === 3).monitored, false);

  assert.match(out, /\[1\/3\] Band X — Album Three \(2019\)\n\s+Deleted 2 files; Lidarr shows the album with 0 files\.\n\s+Blocklisted "Band X - Album Three \+ Album Four \(2019\) \[FLAC\]".*also covered 1 other album.*\n\s+Search started\./);
  assert.match(out, /\[2\/3\] Eminem — .*\n\s+Deleted 3 files.*\n\s+The album was unmonitored; it is monitored now\.\n\s+Not blocklisted: Lidarr's history shows these files were imported without a download/);
  assert.match(out, /\[3\/3\] Point North — Brand New Vision \(2020\)\n.*\n\s+Note: Point North is unmonitored in Lidarr/);
  assert.match(out, /Search for Point North — Brand New Vision \(2020\) finished: 1 release sent to the download client\./);
  assert.match(out, /Done: 3 albums deleted and searched for again\./);
  assert.ok(!out.includes(KEY));
});

test('with "Redownload Failed" on, Lidarr\'s own search is not doubled and multi-album grabs are not marked failed', async () => {
  const fake = await startFakeLidarr({ autoRedownloadFailed: true, grabbed: 0 });
  const s = fake.state;
  const { code, out } = await run([listFor(fake), '--apply'], { env: envFor(fake), input: 'redownload 3 albums\n' });
  assert.equal(code, 0, out);
  assert.deepEqual(summary(fake), [
    'DELETE /api/v1/trackfile/bulk',
    'POST /api/v1/command AlbumSearch [30]',
    'DELETE /api/v1/trackfile/bulk',
    'PUT /api/v1/album/monitor',
    'POST /api/v1/command AlbumSearch [20]',
    'DELETE /api/v1/trackfile/bulk',
    `POST /api/v1/history/failed/${s.ids.g10}`,
  ]);
  // Exactly one search per album, and none for Album Four or the whole artist.
  assert.deepEqual(s.commands.map((c) => `${c.name} ${JSON.stringify(c.body.albumIds)} ${c.trigger}`), ['AlbumSearch [30] manual', 'AlbumSearch [20] manual', 'AlbumSearch [10] unspecified']);
  assert.deepEqual(s.blocklist.map((b) => b.albumIds), [[10]]);
  assert.match(out, /Not blocklisted: that download also covered 1 other album, and with "Redownload Failed" on/);
  assert.match(out, /Search started by Lidarr \("Redownload Failed" is on\); no second search sent\./);
  assert.match(out, /The search found nothing to download for 3 albums; they stay in Lidarr → Wanted → Missing/);
});

test('--apply stops at the first error', async () => {
  // Deleting the first album's files fails: nothing else is written.
  const fake = await startFakeLidarr({ failOn: 'DELETE /api/v1/trackfile/bulk' });
  let r = await run([listFor(fake), '--apply'], { env: envFor(fake), input: 'redownload 3 albums\n' });
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(summary(fake), ['DELETE /api/v1/trackfile/bulk']);
  assert.match(r.out, /\[1\/3\] FAILED: Band X — Album Three \(2019\)\n\s+Lidarr answered 500 to DELETE \/api\/v1\/trackfile\/bulk/);
  assert.match(r.out, /Stopped at the first error\. 0 of 3 albums done; the rest were not touched\./);

  // Marking failed fails after the files are gone: no search, says what state it's in.
  const second = await startFakeLidarr({ failOn: `POST /api/v1/history/failed/${fixture().ids.g30}` });
  r = await run([listFor(second), '--apply'], { env: envFor(second), input: 'redownload 3 albums\n' });
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(summary(second), ['DELETE /api/v1/trackfile/bulk', `POST /api/v1/history/failed/${second.state.ids.g30}`]);
  assert.match(r.out, /Deleted 2 files; Lidarr shows the album with 0 files\.\n\s+Marking the release failed didn't work: .*The album's files are already deleted; in Lidarr, open the album and press Search/);

  // A search that fails stops the run before the next album is emptied.
  const third = await startFakeLidarr({ searchStatus: 'failed' });
  r = await run([listFor(third), '--apply'], { env: envFor(third), input: 'redownload 3 albums\n' });
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(summary(third), ['DELETE /api/v1/trackfile/bulk', `POST /api/v1/history/failed/${third.state.ids.g30}`, 'POST /api/v1/command AlbumSearch [30]']);
  assert.match(r.out, /\[2\/3\] FAILED: Eminem — .*\n\s+Lidarr's search for Band X — Album Three \(2019\) failed: Failed\. Stopped so no more albums are emptied\./);
  assert.match(r.out, /1 of 3 albums done/);
});

test('bad input gives plain messages', async () => {
  const fake = await startFakeLidarr();
  let r = await run([], { env: envFor(fake) });
  assert.equal(r.code, 2);
  assert.match(r.out, /Name the damaged-song list file/);
  r = await run(['/nope/audio-damaged.txt'], { env: envFor(fake) });
  assert.equal(r.code, 1);
  assert.match(r.out, /Can't find the list file \/nope\/audio-damaged\.txt/);
  r = await run([listFor(fake)], { env: envFor(fake, 'wrong-key-5678') });
  assert.equal(r.code, 1);
  assert.match(r.out, /Lidarr refused the API key/);
  assert.ok(!r.out.includes('wrong-key-5678'));
});
