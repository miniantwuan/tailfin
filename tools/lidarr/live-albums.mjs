#!/usr/bin/env node
// Lists, and on request deletes, the live albums Lidarr has files for.
//
//   node tools/lidarr/live-albums.mjs            list only; changes nothing
//   node tools/lidarr/live-albums.mjs --delete   list, ask for a typed confirmation, then delete
//
// Reads LIDARR_URL and LIDARR_API_KEY from server/.env (next to this script's repo), or from the file
// named by TWUANFLIX_ENV_FILE. Node 24, no dependencies. The API key is never printed.
//
// Lidarr API v1, verified against Lidarr/Lidarr develop (0da1454, 2026-11-04) and its
// src/Lidarr.Api.V1/openapi.json:
// - "Live" is a release type, not text: AlbumResource.secondaryTypes is a list of names
//   (Albums/AlbumResource.cs: `SecondaryTypes = model.SecondaryTypes.Select(s => s.Name)`), and the
//   name is exactly "Live" (NzbDrone.Core/Music/Model/SecondaryAlbumType.cs). Artist names and album
//   titles are never looked at, so the band "Live" and studio albums titled "...Live..." are safe.
// - GET /album with no filter returns every album with statistics (trackFileCount, sizeOnDisk), but
//   no embedded artist (AlbumController.GetAlbums → MapToResource(albums, false)); GET /artist fills in
//   names. GET /trackfile?albumId= gives paths and sizes.
// - Delete: DELETE /album/{id}?deleteFiles=true&addImportListExclusion=true, the same call Lidarr's
//   own "Delete album" dialog makes (frontend/src/Store/Actions/albumActions.js). AlbumService.DeleteAlbum
//   removes the album record; MediaFileDeletionService sends its track files to the recycling bin (or
//   deletes them if none is set); ImportListExclusionService adds an exclusion for the album's
//   MusicBrainz id, which RefreshArtistService.GetRemoteChildren skips, so a refresh won't re-add it.
//   The file removal runs in the background after the call returns.
import { readFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const USAGE = 'Usage: node tools/lidarr/live-albums.mjs [--delete]';
const LIVE = 'live';
const TIMEOUT_MS = 120_000; // GET /album on a big library can take a while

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
  return async function lidarr(method, path) {
    let res;
    try {
      res = await fetch(`${url}/api/v1${path}`, {
        method,
        headers: { 'X-Api-Key': key, Accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      const why = err.name === 'TimeoutError' ? `no answer after ${TIMEOUT_MS / 1000}s` : err.cause?.code || err.cause?.message || err.message;
      throw new Fail(`Can't reach Lidarr at ${url} (${redact(why)}). Check that Lidarr is running and that LIDARR_URL in server/.env is right.`);
    }
    const body = await res.text();
    if (res.status === 401 || res.status === 403) {
      throw new Fail('Lidarr refused the API key. Copy it again from Lidarr → Settings → General → Security → API Key into LIDARR_API_KEY in server/.env.');
    }
    if (!res.ok) {
      const err = new Fail(`Lidarr answered ${res.status} to ${method} /api/v1${path}: ${redact(body.slice(0, 300)) || res.statusText}`);
      err.status = res.status;
      throw err;
    }
    if (!body) return undefined;
    try {
      return JSON.parse(body);
    } catch {
      throw new Fail(`${url} answered, but not like Lidarr's API. Check LIDARR_URL in server/.env (include any URL base, e.g. http://host:8686/lidarr).`);
    }
  };
}

// ---------- helpers ----------

const isLive = (album) => (album.secondaryTypes ?? []).some((t) => String(t).toLowerCase() === LIVE);
const fileCount = (album) => album.statistics?.trackFileCount ?? 0;
const yearOf = (album) => (album.releaseDate ? String(album.releaseDate).slice(0, 4) : '????');

function size(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) (n /= 1024), i++;
  return `${n.toFixed(i ? 1 : 0)} ${units[i]}`;
}

/** The deepest folder holding all of an album's files (multi-disc albums often use Disc 1/Disc 2 subfolders). */
function commonFolder(paths) {
  if (!paths.length) return '(no file paths reported)';
  const split = paths.map((p) => p.split(/[\\/]/).slice(0, -1));
  const first = split[0];
  let n = first.length;
  for (const parts of split) {
    let i = 0;
    while (i < n && parts[i] === first[i]) i++;
    n = i;
  }
  const s = paths[0].includes('\\') && !paths[0].includes('/') ? '\\' : '/';
  return first.slice(0, n).join(s) || sep;
}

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

// ---------- main ----------

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(USAGE);
    return 0;
  }
  const unknown = args.filter((a) => a !== '--delete');
  if (unknown.length) {
    console.error(`Unknown option: ${unknown.join(' ')}\n${USAGE}`);
    return 2;
  }
  const deleting = args.includes('--delete');
  const lidarr = lidarrClient(settings());

  const status = await lidarr('GET', '/system/status');
  if (!status || typeof status !== 'object' || !status.version) {
    throw new Fail("That address answered, but not like Lidarr's API. Check LIDARR_URL in server/.env.");
  }
  console.log(`Connected to ${status.appName || 'Lidarr'} ${status.version}.`);
  console.log(deleting ? 'Delete mode: nothing is deleted until you type the confirmation.\n' : 'List only: nothing will be changed.\n');

  const [artists, albums, profiles] = await Promise.all([
    lidarr('GET', '/artist'),
    lidarr('GET', '/album'),
    lidarr('GET', '/metadataprofile'),
  ]);
  const artistById = new Map(artists.map((a) => [a.id, a]));
  const artistName = (album) => artistById.get(album.artistId)?.artistName ?? album.artist?.artistName ?? `(artist #${album.artistId})`;

  const live = albums
    .filter((a) => isLive(a) && fileCount(a) > 0)
    .sort((a, b) => artistName(a).localeCompare(artistName(b)) || yearOf(a).localeCompare(yearOf(b)) || a.title.localeCompare(b.title));

  // Paths and sizes come from the album's track files.
  for (const album of live) {
    const files = (await lidarr('GET', `/trackfile?albumId=${album.id}`)) ?? [];
    album._folder = commonFolder(files.map((f) => f.path).filter(Boolean));
    album._bytes = album.statistics?.sizeOnDisk || files.reduce((sum, f) => sum + (f.size || 0), 0);
  }

  printList(live, artistName);
  const emptied = printEmptyArtists(live, albums, artistById);
  printProfiles(profiles, artists);

  if (!deleting) {
    if (live.length) console.log('\nNothing was changed. To delete these, run again with --delete.');
    return 0;
  }
  if (!live.length) {
    console.log('\nNothing to delete.');
    return 0;
  }

  const phrase = `delete ${live.length} album${live.length === 1 ? '' : 's'}`;
  console.log(
    `\nThis deletes the albums above from Lidarr and removes their files from disk (to Lidarr's Recycling Bin` +
      ` if one is set in Settings → Media Management, otherwise permanently). Lidarr also adds each one to its` +
      ` Import List Exclusions so it isn't added or downloaded again. Artists are not deleted.`,
  );
  const answer = (await ask(`Type "${phrase}" to go ahead, or anything else to cancel: `)).trim();
  if (answer !== phrase) {
    console.log('\nCancelled. Nothing was deleted.');
    return 1;
  }

  console.log('');
  let done = 0;
  for (const album of live) {
    const label = `${artistName(album)} — ${album.title} (${yearOf(album)})`;
    const prefix = `[${done + 1}/${live.length}]`;
    try {
      // Re-check just before deleting, in case Lidarr changed since the list was made.
      const current = await lidarr('GET', `/album/${album.id}`);
      if (!isLive(current)) throw new Fail('Lidarr no longer lists it as a live album, so it was left alone.');
      await lidarr('DELETE', `/album/${album.id}?deleteFiles=true&addImportListExclusion=true`);
      // AlbumService.DeleteAlbum removes the record before returning, so it should be gone now.
      const gone = await lidarr('GET', `/album/${album.id}`).then(
        () => false,
        (err) => {
          if (err.status === 404) return true;
          throw err;
        },
      );
      if (!gone) throw new Fail('Lidarr accepted the delete but still lists the album.');
    } catch (err) {
      console.log(`${prefix} FAILED: ${label}\n    ${err.message}`);
      console.log(`\nStopped at the first error. ${done} of ${live.length} deleted; the rest were not touched.`);
      return 1;
    }
    done++;
    console.log(`${prefix} Deleted: ${label}`);
  }

  console.log(`\nDone: ${done} live album${done === 1 ? '' : 's'} deleted. Lidarr removes the files in the background over the next minute or so.`);
  if (emptied.length) {
    console.log(`${emptied.length} artist${emptied.length === 1 ? ' now has' : 's now have'} no music files in Lidarr (listed above). They were kept; delete them in Lidarr yourself if you want.`);
  }
  console.log("Jellyfin drops the albums after its next music library scan; run one in Jellyfin's dashboard if they still show.");
  return 0;
}

function printList(live, artistName) {
  if (!live.length) {
    console.log('No live albums with files found in Lidarr.');
    return;
  }
  console.log(`Live albums with files on disk (${live.length}):\n`);
  live.forEach((album, i) => {
    const types = album.secondaryTypes.join(', ');
    const discs = album.mediumCount > 1 ? `, ${album.mediumCount} discs` : '';
    const tracks = `${fileCount(album)} track file${fileCount(album) === 1 ? '' : 's'}`;
    console.log(`${String(i + 1).padStart(3)}. ${artistName(album)} — ${album.title} (${yearOf(album)})  [${types}]`);
    console.log(`     ${tracks}${discs}, ${size(album._bytes)}`);
    console.log(`     ${album._folder}`);
  });
  const files = live.reduce((s, a) => s + fileCount(a), 0);
  const bytes = live.reduce((s, a) => s + a._bytes, 0);
  console.log(`\nTotal: ${live.length} album${live.length === 1 ? '' : 's'}, ${files} track files, ${size(bytes)}.`);
  const both = live.filter((a) => a.secondaryTypes.some((t) => String(t).toLowerCase() === 'compilation'));
  if (both.length) {
    console.log(`${both.length} of these ${both.length === 1 ? 'is' : 'are'} also marked Compilation; they count as live and are included.`);
  }
}

/** Artists whose only albums with files are the live ones listed. They are reported, never deleted. */
function printEmptyArtists(live, albums, artistById) {
  const liveIds = new Set(live.map((a) => a.id));
  const artistIds = [...new Set(live.map((a) => a.artistId))];
  const emptied = artistIds.filter((id) => !albums.some((a) => a.artistId === id && !liveIds.has(a.id) && fileCount(a) > 0));
  if (emptied.length) {
    console.log(`\nArtists left with no music files after deleting (they stay in Lidarr; nothing deletes them):`);
    for (const id of emptied) {
      const a = artistById.get(id);
      console.log(`  - ${a?.artistName ?? `(artist #${id})`}${a?.path ? `  ${a.path}` : ''}`);
    }
  }
  return emptied;
}

function printProfiles(profiles, artists) {
  console.log('\nMetadata profiles (these decide which albums Lidarr adds and downloads in future):');
  const allowed = (p, name) => p.secondaryAlbumTypes?.find((i) => String(i.albumType?.name).toLowerCase() === name)?.allowed;
  let anyLive = false;
  for (const p of profiles) {
    const used = artists.filter((a) => a.metadataProfileId === p.id).length;
    const liveOk = allowed(p, LIVE);
    anyLive ||= liveOk === true;
    const state = liveOk === true ? 'Live is ALLOWED (untick it)' : liveOk === false ? 'Live is off' : 'no "Live" entry found';
    const comp = allowed(p, 'compilation') ? '; Compilation is allowed, so albums marked both Compilation and Live still get added' : '';
    console.log(`  - "${p.name}" (${used} artist${used === 1 ? '' : 's'}): ${state}${comp}`);
  }
  if (anyLive) {
    console.log('  To untick: Lidarr → Settings → Profiles → Metadata Profiles → click the profile → Secondary Album Types → untick "Live" → Save.');
  }
  console.log('  Unticking Live does not delete live albums that already have files; Lidarr keeps them. (On the next refresh it');
  console.log('  drops live albums that have no files and were not added by hand; nothing on disk.) Only --delete removes files.');
}

main().then(
  (code) => (process.exitCode = code),
  (err) => {
    console.error(err instanceof Fail ? err.message : `Unexpected error: ${err.stack || err}`);
    process.exitCode = 1;
  },
);
