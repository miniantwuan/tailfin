#!/usr/bin/env node
// Lists, and on request removes, live bonus songs on studio albums (deluxe editions) in Lidarr, by
// switching each album to an edition without them, so Lidarr sees the album as complete and doesn't
// go looking for the deleted songs.
//
//   node tools/lidarr/drop-live-tracks.mjs           list only; changes nothing
//   node tools/lidarr/drop-live-tracks.mjs --apply   list, ask for a typed confirmation, then change
//
// Reads LIDARR_URL and LIDARR_API_KEY from server/.env (next to this script's repo), or from the file
// named by TWUANFLIX_ENV_FILE. Node 24, no dependencies. The API key is never printed.
//
// Lidarr API v1, verified against Lidarr/Lidarr develop (0da1454, 2026-11-04) and tag v3.1.0.4875:
// - Editions are AlbumResource.releases[]; exactly one has monitored=true, and the album's tracks,
//   statistics and Wanted/Missing all follow that one (TrackRepository.GetTracksByAlbum,
//   ArtistStatisticsRepository, AlbumRepository.AlbumsWithoutFiles all filter AlbumRelease.Monitored).
//   GET /track?albumReleaseId= gives any edition's tracklist; tracks carry foreignRecordingId, which
//   is the same recording across editions.
// - Switching the edition is done with the ManualImport command (what Lidarr's Interactive Import
//   sends, frontend InteractiveImportModalContentConnector.js), naming the edition and the tracks for
//   each kept file. ImportApprovedTracks calls ReleaseService.SetMonitored and publishes
//   AlbumEditedEvent(album, album), "deliberately" without the old album so no rescan is triggered.
//   Files already inside the artist folder are re-linked in place (ExistingFile: no move, no rename).
//   We don't use PUT /album/{id}: when the monitored release changes, AlbumEditedService unlinks every
//   track and queues a RescanFolders whose re-identification may pick the old edition again (from the
//   files' MusicBrainz release tags) or reject the files outright when "automatically switch release"
//   is off.
// - After the switch the live files' TrackFile rows still exist, keep their AlbumId, and stay linked to
//   the old edition's tracks (ImportApprovedTracks only deletes the records of the files it re-links;
//   AlbumEditedService does nothing because old and new album are the same object). But
//   GET /trackfile?albumId= (and ?artistId=) no longer return them: MediaFileRepository.GetFilesByAlbum
//   joins TrackFile → Track → AlbumRelease and keeps only AlbumRelease.Monitored. They aren't "unmapped"
//   either (GetUnmappedFiles = files no track links to). So after the switch each live file is looked up
//   by id, GET /trackfile/{id} (BasicRepository.Get, no release filter; 404 when gone), and its path and
//   album compared with the plan before DELETE /trackfile/{id} (TrackFileController →
//   MediaFileDeletionService: recycling bin if set, otherwise permanent).
// - Leftovers from an interrupted run are found the same way: GET /track?albumReleaseId= of the album's
//   other editions (TrackRepository.GetTracksByRelease, no Monitored filter) shows tracks still linked to
//   a file. Only albums with anyReleaseOk=false are checked: ManualImport with disableReleaseSwitching
//   (as sent here) sets that (ManualImportService.Execute), so every album this tool switched has it.
// - Nothing here searches: no search command is sent, ManualImport doesn't scan, and with
//   replaceExistingFiles=false AlbumImportedEvent has NewDownload=false, so no Connect notifications.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const USAGE = 'Usage: node tools/lidarr/drop-live-tracks.mjs [--apply]';
const TIMEOUT_MS = 120_000;
const COMMAND_WAIT_MS = 10 * 60_000;
const POLL_MS = Number(process.env.TWUANFLIX_POLL_MS) || 1000;

class Fail extends Error {}

// ---------- which titles count as live ----------

// Words that only count as "live" when they qualify the title: in brackets, after a dash, or
// "Live Version". Song names like "Alive", "Lives", "Live Wire", "Live Forever" or "Live and Let Die"
// don't match on their own ("Live Wire (Live)" does).
export const LIVE_RULES = [
  { text: 'a bracket that starts with Live: "(Live", "[Live"', re: /[([]\s*live\b/i },
  { text: 'a bracket that ends with Live: "(2015 Live)"', re: /[([][^)\]]*\blive\s*[)\]]/i },
  { text: 'Live at/in/from/on/version/recording/session/performance inside a bracket', re: /[([][^)\]]*\blive\s+(?:at|in|from|on|version|recording|session|performance)\b/i },
  { text: 'a dash then Live, at the end or before at/in/from/on/version/recording, a year, "/" or a bracket: "- Live", "- Live at"', re: /\s[-–—]\s*live(?:\s*$|\s*[/,([]|\s+(?:(?:at|in|from|on|version|recording|session|performance)\b|\d))/i },
  { text: 'en vivo / ao vivo / en directo in a bracket or after a dash', re: /(?:[([]|\s[-–—]\s*)[^)\]]*\b(?:en vivo|ao vivo|en directo)\b/i },
  { text: '"Live Version" or "Live Recording" anywhere', re: /\blive\s+(?:version|recording)\b/i },
];

export const isLiveTitle = (title) => LIVE_RULES.some((r) => r.re.test(String(title ?? '')));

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

// ---------- planning ----------

const norm = (s) =>
  String(s ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[‘’`´]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[‐‑‒–—]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();

const pos = (t) => `${t.mediumNumber}-${String(t.absoluteTrackNumber).padStart(2, '0')}`;
const yearOf = (album) => (album.releaseDate ? String(album.releaseDate).slice(0, 4) : '????');
const countries = (r) => (r.country?.length ? r.country.join('/') : 'no country');
export const describeRelease = (r) => `"${r.title}"${r.disambiguation ? ` (${r.disambiguation})` : ''}, ${r.trackCount} tracks, ${r.format || 'unknown format'}, ${countries(r)}`;

/**
 * Splits an album's files into live and kept (studio) ones, from the monitored edition's tracks.
 * Returns { problem } when the album can't be handled safely.
 */
export function classify(album, tracks, files) {
  const current = (album.releases ?? []).find((r) => r.monitored);
  if (!current) return { problem: "Lidarr has no edition selected for it." };
  const fileById = new Map(files.map((f) => [f.id, f]));
  const byFile = new Map();
  for (const t of tracks) {
    if (!(t.trackFileId > 0)) continue;
    if (!byFile.has(t.trackFileId)) byFile.set(t.trackFileId, []);
    byFile.get(t.trackFileId).push(t);
  }
  const live = [];
  const kept = [];
  for (const [fileId, ts] of byFile) {
    const file = fileById.get(fileId);
    if (!file) return { problem: `Lidarr links a song to file #${fileId}, but doesn't list that file.` };
    if (ts.length > 1) return { problem: `one file (${file.path}) is linked to ${ts.length} songs.` };
    (isLiveTitle(ts[0].title) ? live : kept).push({ track: ts[0], file });
  }
  const unlinked = files.filter((f) => !byFile.has(f.id));
  if (unlinked.length) return { current, live, kept, problem: `${unlinked.length} of its files aren't linked to a song on the current edition.` };
  const order = (a, b) => a.track.mediumNumber - b.track.mediumNumber || a.track.absoluteTrackNumber - b.track.absoluteTrackNumber;
  live.sort(order);
  kept.sort(order);
  return { current, live, kept };
}

/** Pairs each kept file with a track on another edition: same recording first, then same title. */
export function matchTracks(kept, targetTracks) {
  const free = [...targetTracks];
  const pairs = [];
  const rest = [];
  for (const k of kept) {
    const i = k.track.foreignRecordingId ? free.findIndex((t) => t.foreignRecordingId === k.track.foreignRecordingId) : -1;
    if (i >= 0) pairs.push({ ...k, target: free.splice(i, 1)[0], byTitle: false });
    else rest.push(k);
  }
  const lost = [];
  for (const k of rest) {
    const same = free.filter((t) => norm(t.title) === norm(k.track.title));
    const rivals = rest.filter((o) => norm(o.track.title) === norm(k.track.title));
    if (same.length === 1 && rivals.length === 1) {
      free.splice(free.indexOf(same[0]), 1);
      pairs.push({ ...k, target: same[0], byTitle: true });
    } else lost.push(k);
  }
  return { pairs, lost, missing: free };
}

const formatRank = (r, current) => [
  r.format === current.format ? 0 : 1,
  (r.country ?? []).some((c) => (current.country ?? []).includes(c)) ? 0 : 1,
  String(r.status).toLowerCase() === 'official' ? 0 : 1,
  r.mediumCount ?? 99,
  r.id,
];
const byRank = (current) => (a, b) => {
  const x = formatRank(a.release, current);
  const y = formatRank(b.release, current);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
};

/**
 * Picks an edition with no live songs whose tracklist is exactly the kept files (so nothing studio
 * is lost and the album is complete afterwards). `fetchTracks(releaseId)` loads an edition's tracks.
 */
export async function planAlbum(album, tracks, files, fetchTracks) {
  const c = classify(album, tracks, files);
  if (c.problem) return { album, skip: c.problem, ...c };
  if (!c.live.length) return null;
  if (!c.kept.length) return { album, skip: 'every song it has is live; delete the whole album instead.', ...c };

  const others = (album.releases ?? []).filter((r) => !r.monitored);
  const sameSize = others.filter((r) => r.trackCount === c.kept.length);
  const tried = [];
  for (const release of sameSize) {
    const rt = await fetchTracks(release.id);
    const m = matchTracks(c.kept, rt);
    const liveOnIt = rt.filter((t) => isLiveTitle(t.title));
    tried.push({ release, tracks: rt, ...m, liveOnIt });
  }
  const good = tried.filter((t) => !t.lost.length && !t.missing.length && !t.liveOnIt.length && t.tracks.length === c.kept.length);
  if (good.length) {
    good.sort(byRank(c.current));
    const pick = good[0];
    return { album, ...c, target: pick.release, targetTracks: pick.tracks, pairs: pick.pairs };
  }

  let why = `no edition without the live songs keeps all ${c.kept.length} studio track${c.kept.length === 1 ? '' : 's'}.`;
  if (!tried.length) {
    const sizes = [...new Set(others.map((r) => r.trackCount))].sort((a, b) => a - b);
    why += ` No other edition has exactly ${c.kept.length} tracks${sizes.length ? ` (other editions have ${sizes.join(', ')})` : ' (Lidarr knows no other editions)'}.`;
  } else {
    tried.sort((a, b) => a.lost.length + a.liveOnIt.length - (b.lost.length + b.liveOnIt.length));
    const near = tried[0];
    const bits = [];
    if (near.lost.length) bits.push(`would lose ${near.lost.map((k) => `"${k.track.title}"`).join(', ')}`);
    if (near.liveOnIt.length) bits.push(`has live songs too (${near.liveOnIt.map((t) => `"${t.title}"`).join(', ')})`);
    if (!bits.length && near.missing.length) bits.push(`has songs you don't have (${near.missing.map((t) => `"${t.title}"`).join(', ')})`);
    why += ` Closest: ${describeRelease(near.release)}, which ${bits.join(' and ')}.`;
  }
  return { album, skip: why, ...c };
}

// ---------- leftovers from an interrupted run ----------

/** GET /trackfile/{id}, or null when Lidarr has no such record (404). */
async function getTrackFile(lidarr, id) {
  try {
    return await lidarr('GET', `/trackfile/${id}`);
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
}

/**
 * Live files that still belong to `album` but are linked only to songs of an edition that isn't the
 * selected one (what an interrupted earlier run leaves behind). Returns null when there are none.
 */
export async function findLeftovers(lidarr, album) {
  const releases = album.releases ?? [];
  const current = releases.find((r) => r.monitored);
  if (!current || releases.length < 2) return null;
  const currentTracks = (await lidarr('GET', `/track?albumId=${album.id}`)) ?? [];
  const onCurrent = new Set(currentTracks.filter((t) => t.trackFileId > 0).map((t) => t.trackFileId));
  const byFile = new Map();
  for (const release of releases.filter((r) => !r.monitored)) {
    for (const t of (await lidarr('GET', `/track?albumReleaseId=${release.id}`)) ?? []) {
      if (!(t.trackFileId > 0) || onCurrent.has(t.trackFileId)) continue;
      if (!byFile.has(t.trackFileId)) byFile.set(t.trackFileId, { release, tracks: [] });
      byFile.get(t.trackFileId).tracks.push(t);
    }
  }
  const leftovers = [];
  let otherFiles = 0;
  for (const [fileId, { release, tracks }] of byFile) {
    if (tracks.length !== 1 || !isLiveTitle(tracks[0].title)) {
      otherFiles++;
      continue;
    }
    const file = await getTrackFile(lidarr, fileId);
    if (!file) continue; // a link to a record that's gone; nothing to delete through Lidarr
    if (file.albumId !== album.id || !file.path) {
      otherFiles++;
      continue;
    }
    leftovers.push({ track: tracks[0], file, release });
  }
  if (!leftovers.length) return null;
  leftovers.sort((a, b) => a.track.mediumNumber - b.track.mediumNumber || a.track.absoluteTrackNumber - b.track.absoluteTrackNumber || a.file.id - b.file.id);
  const s = album.statistics ?? {};
  const complete = s.totalTrackCount > 0 && s.trackFileCount === s.totalTrackCount;
  return {
    album,
    current,
    leftovers,
    otherFiles,
    skip: complete ? undefined : `its selected edition isn't complete (${s.trackFileCount ?? 0} of ${s.totalTrackCount ?? 0} songs have files), so its ${plural(leftovers.length, 'leftover live file')} were left alone. Check the album in Lidarr first.`,
  };
}

const fileKey = (list) => list.map((x) => `${x.file.id}=${x.file.path}`).sort().join('\n');

/** Deletes the leftover live files of one album after re-checking them against Lidarr right now. */
async function applyLeftovers(lidarr, plan) {
  const id = plan.album.id;
  const fresh = await findLeftovers(lidarr, await lidarr('GET', `/album/${id}`));
  if (!fresh || fresh.skip || fresh.current.id !== plan.current.id || fileKey(fresh.leftovers) !== fileKey(plan.leftovers)) {
    throw new Fail('The album changed in Lidarr since the list was made, so it was left alone. Run the tool again.');
  }
  for (const l of fresh.leftovers) await lidarr('DELETE', `/trackfile/${l.file.id}`);
  await verifyDeleted(lidarr, fresh.leftovers);
  await verifyComplete(lidarr, id, null);
}

async function verifyDeleted(lidarr, list) {
  const left = [];
  for (const l of list) if (await getTrackFile(lidarr, l.file.id)) left.push(l);
  if (left.length) throw new Fail(`Lidarr still lists ${plural(left.length, 'live file')} after deleting: ${left.map((l) => l.file.path).join(', ')}`);
}

async function verifyComplete(lidarr, id, expected) {
  for (let attempt = 0; ; attempt++) {
    const done = await lidarr('GET', `/album/${id}`);
    const s = done.statistics ?? {};
    if (s.totalTrackCount > 0 && s.trackFileCount === s.totalTrackCount && (expected === null || s.trackFileCount === expected)) return;
    if (attempt >= 2) throw new Fail(`The album shows ${s.trackFileCount} of ${s.totalTrackCount} songs afterwards, not complete. Check it in Lidarr.`);
    await sleep(POLL_MS);
  }
}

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
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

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

// ---------- main ----------

export async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    printRule();
    return 0;
  }
  const unknown = argv.filter((a) => a !== '--apply');
  if (unknown.length) {
    console.error(`Unknown option: ${unknown.join(' ')}\n${USAGE}`);
    return 2;
  }
  const applying = argv.includes('--apply');
  const lidarr = lidarrClient(settings());

  const status = await lidarr('GET', '/system/status');
  if (!status || typeof status !== 'object' || !status.version) {
    throw new Fail("That address answered, but not like Lidarr's API. Check LIDARR_URL in server/.env.");
  }
  console.log(`Connected to ${status.appName || 'Lidarr'} ${status.version}.`);
  console.log(applying ? 'Apply mode: nothing is changed until you type the confirmation.\n' : 'List only: nothing will be changed.\n');
  printRule();

  const [artists, albums, media, meta] = await Promise.all([
    lidarr('GET', '/artist'),
    lidarr('GET', '/album'),
    lidarr('GET', '/config/mediamanagement').catch(() => null),
    lidarr('GET', '/config/metadataprovider').catch(() => null),
  ]);
  const artistById = new Map(artists.map((a) => [a.id, a]));
  const artistName = (album) => artistById.get(album.artistId)?.artistName ?? album.artist?.artistName ?? `(artist #${album.artistId})`;
  const albumById = new Map(albums.map((a) => [a.id, a]));

  // Tracks of the selected editions, one request per artist that has files.
  const withFiles = albums.filter((a) => (a.statistics?.trackFileCount ?? 0) > 0);
  const artistIds = [...new Set(withFiles.map((a) => a.artistId))];
  const trackLists = await pool(artistIds, 4, (id) => lidarr('GET', `/track?artistId=${id}`));
  const tracksByAlbum = new Map();
  for (const t of trackLists.flat()) {
    if (!tracksByAlbum.has(t.albumId)) tracksByAlbum.set(t.albumId, []);
    tracksByAlbum.get(t.albumId).push(t);
  }
  const suspects = [...tracksByAlbum.entries()]
    .filter(([id, ts]) => albumById.has(id) && ts.some((t) => t.trackFileId > 0 && isLiveTitle(t.title)))
    .map(([id]) => albumById.get(id))
    .sort((a, b) => artistName(a).localeCompare(artistName(b)) || a.title.localeCompare(b.title));

  const fetchTracks = (releaseId) => lidarr('GET', `/track?albumReleaseId=${releaseId}`);
  const plans = [];
  for (const album of suspects) {
    const files = (await lidarr('GET', `/trackfile?albumId=${album.id}`)) ?? [];
    const plan = await planAlbum(album, tracksByAlbum.get(album.id), files, fetchTracks);
    if (plan) plans.push(plan);
  }
  const todo = plans.filter((p) => !p.skip);
  const skipped = plans.filter((p) => p.skip);

  // Albums an earlier run switched but didn't finish: live files still linked to their old edition.
  const switched = albums
    .filter((a) => a.anyReleaseOk === false && (a.releases ?? []).length > 1)
    .sort((a, b) => artistName(a).localeCompare(artistName(b)) || a.title.localeCompare(b.title));
  const found = (await pool(switched, 4, (a) => findLeftovers(lidarr, a))).filter(Boolean);
  const leftovers = found.filter((l) => !l.skip);
  const leftoversSkipped = found.filter((l) => l.skip);

  printLeftovers(leftovers, leftoversSkipped, artistName);
  printPlans(todo, skipped, artistName, leftovers.length > 0);
  printSettings(media, meta);

  const steps = [...leftovers.map((l) => ({ kind: 'leftover', plan: l })), ...todo.map((p) => ({ kind: 'switch', plan: p }))];
  const albumCount = new Set(steps.map((s) => s.plan.album.id)).size;
  if (!applying) {
    if (steps.length) console.log('\nNothing was changed. To make these changes, run again with --apply.');
    return 0;
  }
  if (!steps.length) {
    console.log('\nNothing to change.');
    return 0;
  }

  const phrase = `apply ${plural(albumCount, 'album')}`;
  console.log(
    `\n${leftovers.length ? 'First this deletes the leftover live files listed above, through Lidarr. Then, f' : 'F'}or each album to change, it` +
      ` switches Lidarr to the edition shown (keeping your studio files where they are), checks the album is complete,` +
      ` then deletes the live files through Lidarr. It goes one album at a time and stops at the first problem.` +
      ` Nothing is searched or downloaded. Skipped albums are not touched.`,
  );
  const answer = (await ask(`Type "${phrase}" to go ahead, or anything else to cancel: `)).trim();
  if (answer !== phrase) {
    console.log('\nCancelled. Nothing was changed.');
    return 1;
  }

  console.log('');
  let done = 0;
  const notInLidarr = [];
  for (const { kind, plan } of steps) {
    const label = `${artistName(plan.album)} — ${plan.album.title}`;
    const prefix = `[${done + 1}/${steps.length}]`;
    let result;
    try {
      result = kind === 'leftover' ? await applyLeftovers(lidarr, plan) : await applyPlan(lidarr, plan, fetchTracks);
    } catch (err) {
      console.log(`${prefix} FAILED: ${label}\n    ${err.message}`);
      console.log(`\nStopped at the first error. ${done} of ${plural(steps.length, 'album')} done; the rest were not touched.`);
      printNotInLidarr(notInLidarr);
      return 1;
    }
    done++;
    if (kind === 'leftover') {
      console.log(`${prefix} Done: ${label} — ${plural(plan.leftovers.length, 'leftover live file')} deleted.`);
      continue;
    }
    const gone = result?.gone ?? [];
    notInLidarr.push(...gone.map((l) => ({ label, path: l.file.path })));
    const deleted = plan.live.length - gone.length;
    console.log(
      `${prefix} Done: ${label} — now ${describeRelease(plan.target)}; ${plural(deleted, 'live file')} deleted` +
        `${gone.length ? `; ${gone.length} more had already gone from Lidarr (see below)` : ''}.`,
    );
  }
  const switchedCount = steps.filter((x) => x.kind === 'switch').length;
  console.log(
    `\nDone: ${[switchedCount ? `${plural(switchedCount, 'album')} switched and their live songs deleted` : '', leftovers.length ? `leftovers cleaned up on ${plural(leftovers.length, 'album')}` : '']
      .filter(Boolean)
      .join('; ')}. Each shows complete in Lidarr.`,
  );
  printNotInLidarr(notInLidarr);
  console.log("Jellyfin drops the deleted songs after its next music library scan; run one in Jellyfin's dashboard if they still show.");
  return 0;
}

function printNotInLidarr(list) {
  if (!list.length) return;
  console.log(`\nLidarr no longer had a record for ${plural(list.length, 'live file')}, so this tool couldn't delete ${list.length === 1 ? 'it' : 'them'}.`);
  console.log('If still on disk, delete by hand (or in Lidarr → Library → Unmapped Files):');
  for (const x of list) console.log(`  ${x.label}: ${x.path}`);
}

function printLeftovers(list, skipped, artistName) {
  if (list.length) {
    console.log(`Left over from an earlier run (${list.length}): these albums are already on the right edition, but some live files from the old one are still there.\n`);
    list.forEach((p, i) => {
      console.log(`${String(i + 1).padStart(3)}. ${artistName(p.album)} — ${p.album.title} (${yearOf(p.album)})`);
      console.log(`     Now:       ${describeRelease(p.current)} (complete)`);
      console.log(`     Delete ${plural(p.leftovers.length, 'leftover live file')}:`);
      for (const l of p.leftovers) console.log(`       ${pos(l.track)}  ${l.track.title}  [${l.file.path}]`);
      if (p.otherFiles) console.log(`     Left alone: ${plural(p.otherFiles, 'other file')} still linked to another edition (not live, or not filed under this album).`);
    });
    const files = list.reduce((n, p) => n + p.leftovers.length, 0);
    console.log(`\nLeftovers: ${plural(list.length, 'album')}, ${plural(files, 'live file')} to delete.\n`);
  }
  if (skipped.length) {
    console.log(`Leftovers not touched (${skipped.length}):`);
    for (const p of skipped) console.log(`  - ${artistName(p.album)} — ${p.album.title}: ${p.skip}`);
    console.log('');
  }
}

/** One album: re-check, ManualImport onto the new edition, verify, delete live files, verify. */
async function applyPlan(lidarr, plan, fetchTracks) {
  const id = plan.album.id;

  // 1. Re-check against Lidarr right now; stop if anything moved since the list was made.
  const album = await lidarr('GET', `/album/${id}`);
  const tracks = await lidarr('GET', `/track?albumId=${id}`);
  const files = (await lidarr('GET', `/trackfile?albumId=${id}`)) ?? [];
  const fresh = await planAlbum(album, tracks, files, fetchTracks);
  const ids = (list) => list.map((x) => x.file.id).sort((a, b) => a - b).join(',');
  if (!fresh || fresh.skip || fresh.target.id !== plan.target.id || ids(fresh.live) !== ids(plan.live) || ids(fresh.kept) !== ids(plan.kept)) {
    throw new Fail('The album changed in Lidarr since the list was made, so it was left alone. Run the tool again.');
  }

  // 2. Re-link the studio files to the new edition. This also makes it the selected edition.
  const command = await lidarr('POST', '/command', {
    name: 'ManualImport',
    importMode: 'auto',
    replaceExistingFiles: false,
    files: fresh.pairs.map((p) => ({
      path: p.file.path,
      artistId: album.artistId,
      albumId: album.id,
      albumReleaseId: fresh.target.id,
      trackIds: [p.target.id],
      quality: p.file.quality,
      releaseGroup: p.file.releaseGroup ?? '',
      indexerFlags: p.file.indexerFlags ?? 0,
      disableReleaseSwitching: true,
    })),
  });
  await waitForCommand(lidarr, command);

  // 3. Check the switch before deleting anything.
  const keptPaths = new Set(fresh.kept.map((k) => k.file.path));
  const after = await lidarr('GET', `/album/${id}`);
  const selected = (after.releases ?? []).find((r) => r.monitored);
  if (selected?.id !== fresh.target.id) {
    throw new Fail(`Lidarr didn't switch the edition (it shows ${selected ? describeRelease(selected) : 'none'}). No files were deleted.`);
  }
  const afterTracks = await lidarr('GET', `/track?albumId=${id}`);
  const afterFiles = (await lidarr('GET', `/trackfile?albumId=${id}`)) ?? [];
  const pathById = new Map(afterFiles.map((f) => [f.id, f.path]));
  const empty = afterTracks.filter((t) => !(t.trackFileId > 0));
  const linked = new Set(afterTracks.filter((t) => t.trackFileId > 0).map((t) => pathById.get(t.trackFileId)));
  if (empty.length || linked.size !== keptPaths.size || [...keptPaths].some((p) => !linked.has(p))) {
    throw new Fail(
      `After switching, ${empty.length ? `${plural(empty.length, 'song')} on the new edition ${empty.length === 1 ? 'has' : 'have'} no file` : "the studio files didn't all link up"}.` +
        ` No files were deleted. In Lidarr, open the album and use Manual Import (or Edit → pick the old edition) to put it back.`,
    );
  }

  // 4. Delete the live files (Lidarr's recycling bin if set). After the switch Lidarr no longer lists
  //    them under ?albumId= (that follows the selected edition only), so each is looked up by id and
  //    must still be exactly the planned file: same path, same album, not linked to the new edition.
  const finish = ' The edition is already switched; run the tool again and it lists this album under "Left over from an earlier run".';
  const onNew = new Set(afterTracks.filter((t) => t.trackFileId > 0).map((t) => t.trackFileId));
  const deleted = [];
  const gone = [];
  for (const l of fresh.live) {
    if (onNew.has(l.file.id)) throw new Fail(`Live file #${l.file.id} is linked to a song on the new edition; stopped before deleting it.${finish}`);
    const now = await getTrackFile(lidarr, l.file.id);
    if (!now) {
      gone.push(l);
      continue;
    }
    if (now.path !== l.file.path || now.albumId !== id) {
      throw new Fail(`Live file #${l.file.id} changed in Lidarr (now ${now.path}); stopped before deleting it.${finish}`);
    }
    await lidarr('DELETE', `/trackfile/${l.file.id}`);
    deleted.push(l);
  }

  // 5. Final check: live files gone, album complete.
  await verifyDeleted(lidarr, deleted);
  await verifyComplete(lidarr, id, fresh.kept.length);
  return { deleted, gone };
}

async function waitForCommand(lidarr, command) {
  if (!command?.id) throw new Fail("Lidarr didn't accept the Manual Import command.");
  const deadline = Date.now() + COMMAND_WAIT_MS;
  let current = command;
  for (;;) {
    const s = String(current.status ?? '').toLowerCase();
    if (s === 'completed') return;
    if (['failed', 'aborted', 'cancelled', 'orphaned'].includes(s)) {
      throw new Fail(`Lidarr's Manual Import ${s}${current.message ? `: ${current.message}` : ''}. No files were deleted.`);
    }
    if (Date.now() > deadline) throw new Fail(`Lidarr's Manual Import didn't finish within ${COMMAND_WAIT_MS / 60000} minutes. No files were deleted; check Lidarr → System → Tasks.`);
    await sleep(POLL_MS);
    current = await lidarr('GET', `/command/${command.id}`);
  }
}

function printRule() {
  console.log('A song counts as live when its title has:');
  for (const r of LIVE_RULES) console.log(`  - ${r.text}`);
  console.log('Song names like "Alive", "Lives", "Live Wire" or "Live Forever" don\'t count on their own.\n');
}

function printPlans(todo, skipped, artistName, hadLeftovers = false) {
  if (!todo.length && !skipped.length) {
    console.log(hadLeftovers ? 'No other albums with live songs on disk found in Lidarr.' : 'No albums with live songs on disk found in Lidarr.');
    return;
  }
  if (todo.length) {
    console.log(`Albums to change (${todo.length}):\n`);
    todo.forEach((p, i) => {
      console.log(`${String(i + 1).padStart(3)}. ${artistName(p.album)} — ${p.album.title} (${yearOf(p.album)})`);
      console.log(`     Now:       ${describeRelease(p.current)}`);
      console.log(`     Switch to: ${describeRelease(p.target)}`);
      console.log(`     Delete ${plural(p.live.length, 'live song')}:`);
      for (const l of p.live) console.log(`       ${pos(l.track)}  ${l.track.title}`);
      const byTitle = p.pairs.filter((x) => x.byTitle);
      console.log(`     Studio songs lost: none (keeps all ${p.kept.length})${byTitle.length ? `; matched by title: ${byTitle.map((x) => `"${x.track.title}"`).join(', ')}` : ''}`);
    });
    const files = todo.reduce((n, p) => n + p.live.length, 0);
    console.log(`\nTotal: ${plural(todo.length, 'album')}, ${plural(files, 'live file')} to delete.`);
  }
  if (skipped.length) {
    console.log(`\nSkipped, left as they are (${skipped.length}):`);
    for (const p of skipped) {
      const n = p.live?.length ? ` (${plural(p.live.length, 'live song')})` : '';
      console.log(`  - ${artistName(p.album)} — ${p.album.title}${n}: ${p.skip}`);
    }
  }
}

function printSettings(media, meta) {
  console.log('');
  if (media) {
    console.log(
      media.recycleBin
        ? `Deleted files go to Lidarr's Recycling Bin: ${media.recycleBin}`
        : 'Lidarr has no Recycling Bin set (Settings → Media Management), so deleted files are gone for good.',
    );
  }
  const w = String(meta?.writeAudioTags ?? '').toLowerCase();
  if (w === 'allfiles' || w === 'sync') {
    console.log('Lidarr is set to write tags to all files (Settings → Metadata), so it rewrites the kept songs\' tags to match the new edition.');
  }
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
