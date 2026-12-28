#!/usr/bin/env node
// Re-downloads albums with damaged songs through Lidarr: deletes the album's files, blocklists the
// release they came from, and searches for that album again.
//
//   node tools/lidarr/redownload-damaged.mjs <damaged-list-file> [--path-map /music=/mediapool/music]
//   node tools/lidarr/redownload-damaged.mjs <damaged-list-file> [--path-map ...] --apply
//
// The list is tools/media/check-audio.sh's output: one song per line, "<path>  <-  <error>". Other
// lines (headers, the per-folder summary) are ignored. --path-map turns the checker's paths into the
// paths Lidarr uses (default /music=/mediapool/music; can be given more than once).
//
// Reads LIDARR_URL and LIDARR_API_KEY from server/.env (next to this script's repo), or from the file
// named by TWUANFLIX_ENV_FILE. Node 24, no dependencies. The API key is never printed.
//
// Lidarr API v1, verified against Lidarr/Lidarr develop (0da1454, 2026-11-04) and tag v3.1.0.4875
// (350860e); every file named below is the same in both unless noted:
// - GET /trackfile?artistId= (TrackFiles/TrackFileController.GetTrackFiles) lists an artist's files
//   with path and albumId; ?albumId= one album's; ?unmapped=true the files on disk Lidarr couldn't
//   match to an album.
// - Delete: DELETE /trackfile/bulk { trackFileIds } (TrackFileController.DeleteTrackFiles) →
//   MediaFileDeletionService.DeleteTrackFile: recycling bin if set, otherwise permanent; the track
//   rows are detached (TrackService.Handle(TrackFileDeletedEvent)) and a "TrackFileDeleted" history
//   item is written. Nothing unmonitors the album: AutoUnmonitorPreviouslyDownloadedTracks is only
//   read by RssSync/DeletedTrackFileSpecification, for files missing on disk.
// - Which release the files came from: GET /history/artist?artistId=&albumId= (HistoryController
//   .GetArtistHistory, a plain list). "trackFileImported" items carry data.fileId / data.importedPath
//   and the downloadId (EntityHistoryService.Handle(TrackImportedEvent)); the "grabbed" item with the
//   same downloadId is the release. Manual imports have no downloadId, so there's nothing to blocklist.
//   GET /history?downloadId=&eventType=1 shows every album that one grab covered.
// - Blocklist: POST /history/failed/{grabHistoryId} (HistoryController.MarkAsFailed →
//   FailedDownloadService.MarkAsFailed(id, skipRedownload: false)). It publishes DownloadFailedEvent
//   for every album grabbed under that downloadId. Handlers: BlocklistService inserts the blocklist
//   entry (artist + release title/hash; develop moved this into Torrent/UsenetBlocklist); history gets
//   "downloadFailed" items; DownloadEventHub does nothing (no tracked download, so nothing is removed
//   from the download client); RedownloadFailedDownloadService, when Settings → Download Clients →
//   "Redownload Failed" is on (and, for interactive-search grabs, "...from Interactive Search"), pushes
//   AlbumSearch for those albums, or ArtistSearch if they are all the artist's albums. Handler errors
//   are only logged, so the tool checks GET /blocklist afterwards.
//   Because that search can cover more albums than the one being fixed, a grab that covered other
//   albums is not marked failed while Redownload Failed is on.
// - Search: POST /command { name: "AlbumSearch", albumIds: [id] } (CommandController.StartCommand,
//   IndexerSearch/AlbumSearchService). AlbumSearch doesn't check monitoring (MonitoredEpisodesOnly is
//   never set), but RSS sync and Wanted only follow monitored albums, so the album is monitored with
//   PUT /album/monitor { albumIds, monitored: true } (AlbumController.SetAlbumsMonitored; no search).
//   GET /command lists queued/started/finished commands, so the tool can see whether Redownload Failed
//   already queued the search, and wait for each search to finish before the next album. A finished
//   AlbumSearch's message is "Album search completed. N reports downloaded."
// - Files must be gone before searching: UpgradeDiskSpecification rejects releases no better than the
//   files on disk.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const USAGE = 'Usage: node tools/lidarr/redownload-damaged.mjs <damaged-list-file> [--path-map /music=/mediapool/music] [--apply]';
const DEFAULT_MAP = '/music=/mediapool/music';
const TIMEOUT_MS = 120_000;
const POLL_MS = Number(process.env.TWUANFLIX_POLL_MS) || 2000;
// One search at a time, and at least this long between starting two searches.
const SEARCH_GAP_MS = process.env.TWUANFLIX_SEARCH_GAP_MS !== undefined ? Number(process.env.TWUANFLIX_SEARCH_GAP_MS) : 15_000;
const SEARCH_WAIT_MS = 10 * 60_000;
const ACTIVE = new Set(['queued', 'started']);

class Fail extends Error {}

// ---------- settings ----------

function readEnvFile(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') throw new Fail(`Can't find ${path}. Run this from /opt/twuanflix (where server/.env lives).`);
    if (err.code === 'EACCES') throw new Fail(`No permission to read ${path}. Run it as the user that owns the file, or with sudo.`);
    throw new Fail(`Can't read ${path}: ${err.message}`);
  }
  const env = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.endsWith(value[0])) value = value.slice(1, -1);
    env[m[1]] = value;
  }
  return env;
}

function settings() {
  const here = dirname(fileURLToPath(import.meta.url));
  const path = process.env.TWUANFLIX_ENV_FILE || resolve(here, '..', '..', 'server', '.env');
  const env = readEnvFile(path);
  const url = (env.LIDARR_URL || '').replace(/\/+$/, '');
  const key = env.LIDARR_API_KEY || '';
  if (!url) throw new Fail(`LIDARR_URL isn't set in ${path}.`);
  if (!/^https?:\/\//i.test(url)) throw new Fail(`LIDARR_URL in ${path} should start with http:// or https://.`);
  if (!key) throw new Fail(`LIDARR_API_KEY isn't set in ${path}.`);
  return { url, key };
}

// ---------- Lidarr ----------

function lidarrClient({ url, key }) {
  const redact = (s) => String(s).split(key).join('***');
  return async function lidarr(method, path, body) {
    let res;
    try {
      res = await fetch(`${url}/api/v1${path}`, {
        method,
        headers: { 'X-Api-Key': key, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      const why = err.name === 'TimeoutError' ? `no answer after ${TIMEOUT_MS / 1000}s` : err.cause?.code || err.cause?.message || err.message;
      throw new Fail(`Can't reach Lidarr at ${url} (${redact(why)}). Check that Lidarr is running and that LIDARR_URL in server/.env is right.`);
    }
    const text = await res.text();
    if (res.status === 401 || res.status === 403) {
      throw new Fail('Lidarr refused the API key. Copy it again from Lidarr → Settings → General → Security → API Key into LIDARR_API_KEY in server/.env.');
    }
    if (!res.ok) {
      const err = new Fail(`Lidarr answered ${res.status} to ${method} /api/v1${path}: ${redact(text.slice(0, 300)) || res.statusText}`);
      err.status = res.status;
      throw err;
    }
    if (!text) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      throw new Fail(`${url} answered, but not like Lidarr's API. Check LIDARR_URL in server/.env (include any URL base, e.g. http://host:8686/lidarr).`);
    }
  };
}

// ---------- the damaged list ----------

const SEP = '  <-  ';

/** Reads check-audio.sh's damaged-song lines. Returns unique { path, error } in file order. */
export function parseDamagedList(text) {
  const seen = new Set();
  const songs = [];
  let ignored = 0;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trimStart();
    const at = line.indexOf(SEP);
    if (!line.startsWith('/') || at < 0) {
      if (raw.trim()) ignored++;
      continue;
    }
    const path = line.slice(0, at);
    if (seen.has(path)) continue;
    seen.add(path);
    songs.push({ path, error: line.slice(at + SEP.length).trim() });
  }
  return { songs, ignored };
}

/** "/music=/mediapool/music" → { from, to } (no trailing slashes). */
export function parsePathMap(spec) {
  const m = /^(\/[^=]*)=(\/.*)$/.exec(String(spec ?? ''));
  if (!m) throw new Fail(`--path-map should look like /music=/mediapool/music (got "${spec}").`);
  const trim = (p) => (p.length > 1 ? p.replace(/\/+$/, '') : p);
  return { from: trim(m[1]), to: trim(m[2]) };
}

/** Applies the longest matching map; paths outside every map are returned unchanged. */
export function mapPath(path, maps) {
  let best = null;
  for (const m of maps) {
    if ((path === m.from || path.startsWith(m.from === '/' ? '/' : `${m.from}/`)) && (!best || m.from.length > best.from.length)) best = m;
  }
  if (!best) return path;
  return best.to + path.slice(best.from === '/' ? 0 : best.from.length);
}

const nfc = (p) => String(p).normalize('NFC');
const under = (path, folder) => {
  const f = nfc(folder).replace(/\/+$/, '');
  return nfc(path).startsWith(`${f}/`);
};

// ---------- which release the files came from ----------

const isEvent = (h, name) => String(h.eventType).toLowerCase() === name.toLowerCase();

/**
 * Finds the grab(s) the album's current files were downloaded from, using its history.
 * Returns { grabs: [historyItem...] } or { grabs: [], reason }.
 */
export function findGrabs(history, files) {
  const ids = new Set(files.map((f) => String(f.id)));
  const paths = new Set(files.map((f) => nfc(f.path)));
  const newestFirst = [...history].sort((a, b) => String(b.date).localeCompare(String(a.date)) || b.id - a.id);
  const imports = newestFirst.filter((h) => isEvent(h, 'trackFileImported') && (ids.has(String(h.data?.fileId)) || paths.has(nfc(h.data?.importedPath ?? ''))));
  let downloadIds = [...new Set(imports.map((h) => h.downloadId).filter(Boolean))];
  if (!imports.length) {
    // Files re-read by a rescan get new ids; fall back to the album's latest completed download.
    const done = newestFirst.find((h) => isEvent(h, 'downloadImported') && h.downloadId);
    if (done) downloadIds = [done.downloadId];
  }
  if (!downloadIds.length) {
    const why = imports.length
      ? "Lidarr's history shows these files were imported without a download (manual or disk import)"
      : "Lidarr's history doesn't show which download these files came from (imported manually, or from before history was kept)";
    return { grabs: [], reason: why };
  }
  const grabs = [];
  const lost = [];
  for (const id of downloadIds) {
    const g = newestFirst.find((h) => isEvent(h, 'grabbed') && h.downloadId === id);
    if (g) grabs.push(g);
    else lost.push(id);
  }
  if (!grabs.length) return { grabs: [], reason: "the download these files came from is in Lidarr's history, but its grab isn't" };
  return { grabs, lostDownloads: lost.length };
}

// ---------- formatting ----------

const yearOf = (album) => (album.releaseDate ? String(album.releaseDate).slice(0, 4) : '????');
const countries = (r) => (r.country?.length ? r.country.join('/') : 'no country');
const describeRelease = (r) => `"${r.title}"${r.disambiguation ? ` (${r.disambiguation})` : ''}, ${r.trackCount} tracks, ${r.format || 'unknown format'}, ${countries(r)}`;
const describeGrab = (g) => {
  const bits = [g.data?.indexer, g.date ? `grabbed ${String(g.date).slice(0, 10)}` : null].filter(Boolean);
  return `"${g.sourceTitle}"${bits.length ? ` (${bits.join(', ')})` : ''}`;
};
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const sameIds = (a, b) => JSON.stringify([...(a ?? [])].map(Number).sort((x, y) => x - y)) === JSON.stringify([...(b ?? [])].map(Number).sort((x, y) => x - y));

// ---------- helpers ----------

function ask(question) {
  return new Promise((resolveAnswer) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
    let answered = false;
    rl.question(question, (answer) => {
      answered = true;
      rl.close();
      resolveAnswer(answer);
    });
    rl.on('close', () => {
      if (!answered) resolveAnswer('');
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

function parseArgs(argv) {
  const opts = { file: null, maps: [], apply: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') opts.apply = true;
    else if (a === '--path-map') {
      if (i + 1 >= argv.length) throw new Fail(`--path-map needs a value, e.g. --path-map ${DEFAULT_MAP}\n${USAGE}`);
      opts.maps.push(parsePathMap(argv[++i]));
    } else if (a.startsWith('--path-map=')) opts.maps.push(parsePathMap(a.slice('--path-map='.length)));
    else if (a.startsWith('-')) throw new Fail(`Unknown option: ${a}\n${USAGE}`);
    else if (opts.file) throw new Fail(`Only one list file, please (got "${opts.file}" and "${a}").\n${USAGE}`);
    else opts.file = a;
  }
  if (!opts.file) throw new Fail(`Name the damaged-song list file.\n${USAGE}`);
  if (!opts.maps.length) opts.maps.push(parsePathMap(DEFAULT_MAP));
  return opts;
}

function readList(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') throw new Fail(`Can't find the list file ${file}. Copy it over first (see docs/SETUP.md, "Re-downloading damaged albums").`);
    if (err.code === 'EACCES') throw new Fail(`No permission to read ${file}.`);
    throw new Fail(`Can't read ${file}: ${err.message}`);
  }
}

// ---------- planning ----------

/** Looks every damaged song up in Lidarr and builds one plan per album. */
async function buildPlans(lidarr, songs, maps, config) {
  const artists = (await lidarr('GET', '/artist')) ?? [];
  const mapped = songs.map((s) => ({ ...s, lidarrPath: mapPath(s.path, maps) }));

  // Which artist folder each song is in (longest folder wins).
  const byArtist = new Map();
  const untracked = [];
  for (const s of mapped) {
    const owner = artists.filter((a) => a.path && under(s.lidarrPath, a.path)).sort((a, b) => b.path.length - a.path.length)[0];
    if (!owner) untracked.push({ ...s, reason: 'not inside any artist folder Lidarr knows' });
    else {
      if (!byArtist.has(owner.id)) byArtist.set(owner.id, { artist: owner, songs: [] });
      byArtist.get(owner.id).songs.push(s);
    }
  }

  const groups = [...byArtist.values()];
  const fileLists = await pool(groups, 4, (g) => lidarr('GET', `/trackfile?artistId=${g.artist.id}`));
  let unmapped = null;
  const albumsFound = new Map(); // albumId → { artist, damaged: [{song, file}] }
  const stillLost = [];
  groups.forEach((g, i) => {
    const byPath = new Map((fileLists[i] ?? []).map((f) => [nfc(f.path), f]));
    for (const s of g.songs) {
      const f = byPath.get(nfc(s.lidarrPath));
      if (!f || !(f.albumId > 0)) {
        stillLost.push({ ...s, artist: g.artist });
        continue;
      }
      if (!albumsFound.has(f.albumId)) albumsFound.set(f.albumId, { artist: g.artist, damaged: [] });
      albumsFound.get(f.albumId).damaged.push({ song: s, file: f });
    }
  });
  if (stillLost.length) {
    unmapped = await lidarr('GET', '/trackfile?unmapped=true').catch(() => null);
    const unmappedPaths = new Set((unmapped ?? []).map((f) => nfc(f.path)));
    for (const s of stillLost) {
      untracked.push({
        ...s,
        reason: unmappedPaths.has(nfc(s.lidarrPath))
          ? `Lidarr sees the file but hasn't matched it to an album (an "unmapped file" under ${s.artist.artistName})`
          : `inside ${s.artist.artistName}'s folder, but Lidarr has no track file for it`,
      });
    }
  }

  const albumIds = [...albumsFound.keys()];
  const plans = await pool(albumIds, 4, async (albumId) => {
    const found = albumsFound.get(albumId);
    const [album, files, history] = await Promise.all([
      lidarr('GET', `/album/${albumId}`),
      lidarr('GET', `/trackfile?albumId=${albumId}`),
      lidarr('GET', `/history/artist?artistId=${found.artist.id}&albumId=${albumId}`),
    ]);
    const plan = { album, artist: found.artist, damaged: found.damaged, files: files ?? [], ...findGrabs(history ?? [], files ?? []) };
    plan.release = (album.releases ?? []).find((r) => r.monitored) ?? null;
    plan.blocklist = [];
    plan.notBlocklisted = [];
    for (const g of plan.grabs) {
      const covered = g.downloadId ? ((await lidarr('GET', `/history?downloadId=${encodeURIComponent(g.downloadId)}&eventType=1&page=1&pageSize=250`))?.records ?? []) : [];
      const others = [...new Set(covered.filter((h) => isEvent(h, 'grabbed') && h.albumId !== albumId).map((h) => h.albumId))];
      const interactive = String(g.data?.releaseSource ?? '').toLowerCase() === 'interactivesearch';
      const redownloads = config.redownload && (!interactive || config.redownloadInteractive);
      if (others.length && redownloads) {
        plan.notBlocklisted.push({ grab: g, why: `that download also covered ${plural(others.length, 'other album')}, and with "Redownload Failed" on, marking it failed would make Lidarr search for all of them` });
      } else plan.blocklist.push({ grab: g, others, redownloads });
    }
    return plan;
  });
  const name = (p) => p.artist.artistName ?? '';
  plans.sort((a, b) => name(a).localeCompare(name(b)) || String(a.album.title).localeCompare(String(b.album.title)));
  return { plans, untracked, artistCount: artists.length };
}

// ---------- main ----------

export async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    return 0;
  }
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(err.message);
    return 2;
  }
  const { songs, ignored } = parseDamagedList(readList(opts.file));
  if (!songs.length) throw new Fail(`No damaged songs found in ${opts.file}. Each line should look like "/music/Artist/Album/song.flac  <-  error".`);

  const lidarr = lidarrClient(settings());
  const status = await lidarr('GET', '/system/status');
  if (!status || typeof status !== 'object' || !status.version) {
    throw new Fail("That address answered, but not like Lidarr's API. Check LIDARR_URL in server/.env.");
  }
  console.log(`Connected to ${status.appName || 'Lidarr'} ${status.version}.`);
  console.log(opts.apply ? 'Apply mode: nothing is changed until you type the confirmation.\n' : 'List only: nothing will be changed.\n');
  console.log(`Read ${plural(songs.length, 'damaged song')} from ${opts.file}${ignored ? ` (${plural(ignored, 'other line')} ignored)` : ''}.`);
  console.log(`Paths: ${opts.maps.map((m) => `${m.from} → ${m.to}`).join(', ')}\n`);

  const [media, dl] = await Promise.all([lidarr('GET', '/config/mediamanagement').catch(() => null), lidarr('GET', '/config/downloadclient').catch(() => null)]);
  // If the setting can't be read, assume Lidarr will search by itself (the cautious choice).
  const config = { redownload: dl ? !!dl.autoRedownloadFailed : true, redownloadInteractive: dl ? !!dl.autoRedownloadFailedFromInteractiveSearch : true, known: !!dl };

  const { plans, untracked } = await buildPlans(lidarr, songs, opts.maps, config);
  printPlans(plans, untracked, opts.maps);
  printSettings(media, config);

  if (!opts.apply) {
    if (plans.length) console.log('\nNothing was changed. To re-download these albums, run again with --apply.');
    return 0;
  }
  if (!plans.length) {
    console.log('\nNothing to re-download.');
    return 0;
  }

  const phrase = `redownload ${plural(plans.length, 'album')}`;
  console.log(
    '\nFor each album above, one at a time, this deletes all its files through Lidarr, blocklists the release they' +
      ' came from (where shown), makes sure the album is monitored, and searches for that album. It waits for each' +
      ` search to finish, and at least ${Math.round(SEARCH_GAP_MS / 1000)}s, before the next album, and stops at the first error.` +
      ' Nothing else in Lidarr is touched.',
  );
  const answer = (await ask(`Type "${phrase}" to go ahead, or anything else to cancel: `)).trim();
  if (answer !== phrase) {
    console.log('\nCancelled. Nothing was changed.');
    return 1;
  }

  console.log('');
  const run = { lastSearch: null, failedDownloads: new Set(), results: [] };
  let done = 0;
  for (const plan of plans) {
    const label = `${plan.artist.artistName} — ${plan.album.title} (${yearOf(plan.album)})`;
    const prefix = `[${done + 1}/${plans.length}]`;
    const notes = [];
    try {
      await waitForSearch(lidarr, run);
      await applyPlan(lidarr, plan, run, notes);
      done++;
      console.log(`${prefix} ${label}`);
      for (const n of notes) console.log(`    ${n}`);
    } catch (err) {
      console.log(`${prefix} FAILED: ${label}`);
      for (const n of notes) console.log(`    ${n}`);
      console.log(`    ${err.message}`);
      console.log(`\nStopped at the first error. ${done} of ${plans.length} albums done; the rest were not touched.`);
      return 1;
    }
  }
  try {
    await waitForSearch(lidarr, run, true);
  } catch (err) {
    console.log(`\n${err.message}`);
    return 1;
  }

  const nothing = run.results.filter((r) => r.grabbed === 0);
  console.log(`\nDone: ${plural(done, 'album')} deleted and searched for again.`);
  if (nothing.length) {
    console.log(`The search found nothing to download for ${plural(nothing.length, 'album')}; they stay in Lidarr → Wanted → Missing, and Lidarr keeps looking:`);
    for (const r of nothing) console.log(`  - ${r.label}`);
  }
  console.log('Follow the downloads in Lidarr → Activity → Queue. Once imported, Jellyfin picks them up at its next music library scan.');
  return 0;
}

/** One album: re-check, delete its files, check, monitor, blocklist, search. Adds what it did to `notes`. */
async function applyPlan(lidarr, plan, run, notes) {
  const id = plan.album.id;
  const label = `${plan.artist.artistName} — ${plan.album.title} (${yearOf(plan.album)})`;

  // 1. Re-check: the album's files must be the ones listed.
  const files = (await lidarr('GET', `/trackfile?albumId=${id}`)) ?? [];
  if (!sameIds(files.map((f) => f.id), plan.files.map((f) => f.id))) {
    throw new Fail('The album\'s files changed in Lidarr since the list was made, so it was left alone. Run the tool again.');
  }

  // 2. Delete all its files (recycling bin if set), then check none are left.
  await lidarr('DELETE', '/trackfile/bulk', { trackFileIds: files.map((f) => f.id) });
  for (let attempt = 0; ; attempt++) {
    const left = (await lidarr('GET', `/trackfile?albumId=${id}`)) ?? [];
    if (!left.length) break;
    if (attempt >= 2) throw new Fail(`Lidarr still lists ${plural(left.length, 'file')} for the album after deleting. Nothing was blocklisted or searched; check the album in Lidarr.`);
    await sleep(POLL_MS);
  }
  notes.push(`Deleted ${plural(files.length, 'file')}; Lidarr shows the album with 0 files.`);
  const after = (s) => `${s} The album's files are already deleted; in Lidarr, open the album and press Search to get it back.`;

  // 3. Monitored, so RSS sync and Wanted keep looking for it.
  const album = await lidarr('GET', `/album/${id}`);
  if (!album.monitored) {
    const res = await lidarr('PUT', '/album/monitor', { albumIds: [id], monitored: true });
    const ok = Array.isArray(res) ? res.find((a) => a.id === id)?.monitored : undefined;
    if (ok === false) throw new Fail(after("Lidarr didn't mark the album monitored."));
    notes.push('The album was unmonitored; it is monitored now.');
  }
  if (plan.artist.monitored === false) notes.push(`Note: ${plan.artist.artistName} is unmonitored in Lidarr, so only this search looks for the album (RSS sync won't). Left as is.`);

  // 4. Blocklist the release(s) the files came from, and see whether Lidarr started the search itself.
  let lidarrSearch = null;
  let deferred = null;
  for (const b of plan.blocklist) {
    if (b.grab.downloadId && run.failedDownloads.has(b.grab.downloadId)) {
      notes.push(`Release ${describeGrab(b.grab)} was already blocklisted earlier in this run.`);
      continue;
    }
    const before = new Set(((await lidarr('GET', '/command')) ?? []).map((c) => c.id));
    const started = Date.now();
    try {
      await lidarr('POST', `/history/failed/${b.grab.id}`);
    } catch (err) {
      throw new Fail(after(`Marking the release failed didn't work: ${err.message}`));
    }
    if (b.grab.downloadId) run.failedDownloads.add(b.grab.downloadId);

    const commands = (await lidarr('GET', '/command')) ?? [];
    const fresh = commands.filter((c) => !before.has(c.id) && ['AlbumSearch', 'ArtistSearch'].includes(c.name));
    const mine = commands.find((c) => c.name === 'AlbumSearch' && sameIds(c.body?.albumIds, [id]) && (!before.has(c.id) || ACTIVE.has(String(c.status).toLowerCase())));
    const wider = fresh.filter((c) => !(c.name === 'AlbumSearch' && sameIds(c.body?.albumIds, [id])));
    if (wider.length) {
      const what = wider.map((c) => (c.name === 'ArtistSearch' ? `a search for all of artist #${c.body?.artistId}'s albums` : `a search for albums ${(c.body?.albumIds ?? []).join(', ')}`)).join('; ');
      throw new Fail(`After marking the release failed, Lidarr started ${what}. Stopped so nothing more is searched. Check Lidarr → System → Tasks → Queue.`);
    }
    if (mine) lidarrSearch = mine;

    const blocklist = (await lidarr('GET', '/blocklist?page=1&pageSize=50&sortKey=date&sortDirection=descending'))?.records ?? [];
    const entry = blocklist.find((e) => e.artistId === plan.artist.id && e.sourceTitle === b.grab.sourceTitle && (e.albumIds ?? []).includes(id) && Date.parse(e.date) >= started - 5 * 60_000);
    if (entry) notes.push(`Blocklisted ${describeGrab(b.grab)}${b.others.length ? ` (that download also covered ${plural(b.others.length, 'other album')}; it's blocklisted for them too)` : ''}.`);
    else deferred = `Lidarr accepted "mark as failed" for ${describeGrab(b.grab)}, but no blocklist entry appeared (Activity → Blocklist). Check Lidarr's logs.`;
  }
  for (const n of plan.notBlocklisted) notes.push(`Not blocklisted: ${describeGrab(n.grab)}: ${n.why}.`);
  if (!plan.grabs.length) notes.push(`Not blocklisted: ${plan.reason}.`);

  // 5. Search for this album, unless Lidarr's "Redownload Failed" already queued exactly that.
  if (lidarrSearch) {
    notes.push('Search started by Lidarr ("Redownload Failed" is on); no second search sent.');
  } else {
    let command;
    try {
      command = await lidarr('POST', '/command', { name: 'AlbumSearch', albumIds: [id] });
    } catch (err) {
      throw new Fail(after(`Starting the search didn't work: ${err.message}`));
    }
    if (!command?.id) throw new Fail(after("Lidarr didn't accept the search."));
    lidarrSearch = command;
    notes.push('Search started.');
  }
  run.lastSearch = { id: lidarrSearch.id, startedAt: Date.now(), label };
  if (deferred) throw new Fail(`${deferred} The album's files are deleted and the search was started; stopped before the next album.`);
}

/** Waits for the previous album's search to finish and for the gap between searches; reports its result. */
async function waitForSearch(lidarr, run, last = false) {
  const prev = run.lastSearch;
  if (!prev) return;
  const deadline = Date.now() + SEARCH_WAIT_MS;
  for (;;) {
    const c = await lidarr('GET', `/command/${prev.id}`).catch((err) => {
      if (err.status === 404) return { status: 'completed', message: '' };
      throw err;
    });
    const s = String(c?.status ?? '').toLowerCase();
    if (!ACTIVE.has(s)) {
      if (s !== 'completed') {
        throw new Fail(`Lidarr's search for ${prev.label} ${s || 'ended'}${c?.message ? `: ${c.message}` : ''}. Stopped so no more albums are emptied. Check Lidarr → System → Tasks and your indexers.`);
      }
      const m = /(\d+)\s+reports?\s+downloaded/i.exec(c?.message ?? '');
      const grabbed = m ? Number(m[1]) : null;
      run.results.push({ label: prev.label, grabbed });
      console.log(`    Search for ${prev.label} finished: ${grabbed === null ? (c?.message || 'done') : grabbed === 0 ? 'nothing found to download yet' : `${plural(grabbed, 'release')} sent to the download client`}.`);
      break;
    }
    if (Date.now() > deadline) throw new Fail(`Lidarr's search for ${prev.label} is still running after ${SEARCH_WAIT_MS / 60000} minutes. Stopped before the next album; check Lidarr → System → Tasks.`);
    await sleep(POLL_MS);
  }
  run.lastSearch = null;
  if (!last) {
    const wait = prev.startedAt + SEARCH_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
  }
}

// ---------- printing ----------

function printPlans(plans, untracked, maps) {
  if (plans.length) {
    console.log(`Albums to re-download (${plans.length}):\n`);
    plans.forEach((p, i) => {
      const s = p.album.statistics ?? {};
      console.log(`${String(i + 1).padStart(3)}. ${p.artist.artistName} — ${p.album.title} (${yearOf(p.album)})`);
      console.log(`     Damaged:  ${p.damaged.length} of ${plural(p.files.length, 'song')} on disk${s.totalTrackCount !== undefined ? ` (album has ${s.totalTrackCount} tracks)` : ''}`);
      console.log(`     Edition:  ${p.release ? describeRelease(p.release) : 'none selected'}`);
      if (p.grabs.length) for (const g of p.grabs) console.log(`     From:     ${describeGrab(g)}`);
      else console.log(`     From:     unknown: ${p.reason}, so there's nothing to blocklist`);
      const steps = [`delete all ${plural(p.files.length, 'file')}`];
      if (p.blocklist.length) steps.push(`blocklist ${p.blocklist.length === 1 ? 'that release' : `those ${p.blocklist.length} releases`}`);
      if (!p.album.monitored) steps.push('monitor the album (unmonitored now)');
      steps.push('search for this album');
      console.log(`     Plan:     ${steps.join(', then ')}`);
      for (const n of p.notBlocklisted) console.log(`     Not blocklisted: ${n.why}.`);
      for (const b of p.blocklist) if (b.others.length) console.log(`     Note: that download also covered ${plural(b.others.length, 'other album')}; the blocklist entry covers them too (their files aren't touched).`);
      if (p.artist.monitored === false) console.log(`     Note: ${p.artist.artistName} is unmonitored in Lidarr (left as is).`);
    });
    const songs = plans.reduce((n, p) => n + p.damaged.length, 0);
    const files = plans.reduce((n, p) => n + p.files.length, 0);
    console.log(`\nTotal: ${plural(plans.length, 'album')}, ${plural(songs, 'damaged song')}, ${plural(files, 'file')} to delete and download again.`);
  } else {
    console.log('None of the damaged songs belong to an album in Lidarr.');
  }
  if (untracked.length) {
    console.log(`\nNot in Lidarr, left alone (${untracked.length}):`);
    for (const u of untracked) console.log(`  - ${u.lidarrPath}\n      ${u.reason}`);
    if (!plans.length && untracked.every((u) => u.reason.startsWith('not inside'))) {
      console.log(`\nNone of the paths are inside a Lidarr artist folder. Check --path-map (now ${maps.map((m) => `${m.from}=${m.to}`).join(', ')}): the right-hand side should be where Lidarr sees the music.`);
    }
  }
}

function printSettings(media, config) {
  console.log('');
  if (media) {
    console.log(
      media.recycleBin
        ? `Deleted files go to Lidarr's Recycling Bin: ${media.recycleBin}`
        : 'Lidarr has no Recycling Bin set (Settings → Media Management), so deleted files are gone for good.',
    );
  }
  if (!config.known) console.log("Couldn't read Lidarr's Failed Download Handling settings; assuming \"Redownload Failed\" is on.");
  else if (config.redownload) console.log('"Redownload Failed" is on (Settings → Download Clients): when a release is blocklisted, Lidarr starts the search itself, and the tool doesn\'t search twice.');
  else console.log('"Redownload Failed" is off (Settings → Download Clients): the tool starts each search itself.');
}

const invoked = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked) {
  main().then(
    (code) => (process.exitCode = code),
    (err) => {
      console.error(err instanceof Fail ? err.message : `Unexpected error: ${err.stack || err}`);
      process.exitCode = 1;
    },
  );
}
