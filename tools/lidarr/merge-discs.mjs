#!/usr/bin/env node
// Merges multi-disc albums that Lidarr split into disc folders Jellyfin doesn't recognise
// ("12 Vinyl 01", "Enhanced CD 02"...), so each shows once in Jellyfin. It changes Lidarr's Multi
// Disc Track Format to put every disc in the album folder, with the disc number in the file name,
// then has Lidarr rename only those albums' files.
//
//   node tools/lidarr/merge-discs.mjs           list only; changes nothing
//   node tools/lidarr/merge-discs.mjs --apply   list, ask for a typed confirmation, then change
//
// Reads LIDARR_URL and LIDARR_API_KEY from server/.env (next to this script's repo), or from the file
// named by TWUANFLIX_ENV_FILE. Node 24, no dependencies. The API key is never printed.
//
// Lidarr API v1, verified against Lidarr/Lidarr tag v3.1.0.4875 (350860e) and develop (0da1454,
// 2026-11-04); every file named below is the same in both:
// - GET /config/naming (Config/NamingConfigController.GetNamingConfig): renameTracks,
//   replaceIllegalCharacters, colonReplacementFormat, standardTrackFormat, multiDiscTrackFormat,
//   artistFolderFormat, id, plus derived includeArtistName/.../numberStyle.
//   PUT /config/naming (UpdateNamingConfig, [RestPutById] "{id:int?}"; the settings page PUTs the
//   whole object to /config/naming, frontend Store/Actions/Settings/naming.js + createSaveHandler):
//   NamingConfigResourceMapper.ToModel copies every model field from the body, so a partial body
//   would blank the others. The tool sends back the full object it read with one field changed.
//   Both formats are validated (FileNameValidation.ValidTrackFormat: needs {Track Title} and {track}).
//   It answers 202 with the saved config (RestController.Accepted).
// - GET /config/naming/examples?<config fields> (GetExamples) renders Lidarr's own sample for a
//   proposed config when id != 0. Read-only.
// - Which format applies (Organizer/FileNameBuilder.BuildTrackFileName): MultiDiscTrackFormat when the
//   album's selected release has more than one medium, else StandardTrackFormat; with renameTracks off
//   the original file name is kept. {medium:00} is the track's disc number, {track:00} its number on
//   that disc. Defaults (Organizer/NamingConfig.Default): standard
//   "{Album Title} ({Release Year})/{Artist Name} - {Album Title} - {track:00} - {Track Title}",
//   multi-disc "{Album Title} ({Release Year})/{Medium Format} {medium:00}/{Artist Name} - ...".
// - GET /trackfile?artistId= (TrackFiles/TrackFileController.GetTrackFiles): the artist's files with
//   id, albumId, path. GET /album (AlbumController.GetAlbums) for titles and media.
// - GET /rename?artistId=&albumId= (Tracks/RenameTrackController → MediaFiles/RenameTrackFileService
//   .GetRenamePreviews): { artistId, albumId, trackNumbers, trackFileId, existingPath, newPath } for
//   each file whose path differs from what the CURRENT naming config gives. Files not linked to a
//   track are left out.
// - POST /command { name: "RenameFiles", artistId, files: [trackFileIds] } (MediaFiles/Commands/
//   RenameFilesCommand; what Organize sends, frontend Organize/OrganizePreviewModalContentConnector.js).
//   RenameTrackFileService moves only those files (TrackFileMovingService.MoveTrackFile, no tag
//   writes), moves their tracked extra files (Extras/ExtraService.Handle(ArtistRenamedEvent)), then
//   removes empty folders under the artist. A file whose target exists, or that fails, is only logged
//   and the command still completes, so the tool re-checks the paths afterwards. Final message:
//   "N selected track files renamed for <artist>".
// Jellyfin 12.2 (jellyfin/jellyfin ca0f16e, Emby.Naming/Audio/AlbumParser.IsMultiPart and
// Common/NamingOptions.AlbumStackingPrefixes): a subfolder is a disc of its parent album when its name,
// after turning runs of "-", ".", "(", ")" and spaces into one space, starts (any case) with cd,
// digital media, disc, disk, vol, volume, part or act, followed by a whole number.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const USAGE = 'Usage: node tools/lidarr/merge-discs.mjs [--apply]';
const TIMEOUT_MS = 120_000;
const COMMAND_WAIT_MS = 10 * 60_000;
const POLL_MS = Number(process.env.TWUANFLIX_POLL_MS) || 1000;
const SNAPSHOT = 'zfs snapshot mediapool@before-disc-merge';

class Fail extends Error {}

// ---------- Jellyfin's disc-folder rule ----------

export const JELLYFIN_DISC_PREFIXES = ['cd', 'digital media', 'disc', 'disk', 'vol', 'volume', 'part', 'act'];

/** True when Jellyfin 12.2 treats a folder with this name as a disc of the album above it. */
export function jellyfinSeesDisc(name) {
  const clean = String(name ?? '').replace(/[-.()\s]+/g, ' ').trimStart();
  if (!clean) return false;
  const lower = clean.toLowerCase();
  for (const prefix of JELLYFIN_DISC_PREFIXES) {
    if (!lower.startsWith(prefix)) continue;
    const first = clean.slice(prefix.length).trim().split(' ')[0];
    // .NET int.TryParse (NumberStyles.Integer): optional sign, ASCII digits, must fit in an int.
    if (/^\+?\d+$/.test(first) && Number(first.replace('+', '')) <= 2147483647) return true;
  }
  return false;
}

// ---------- naming formats ----------

// Lidarr splits a format on / and \ and drops empty parts (FileNameBuilder.BuildTrackFileName).
const parts = (format) => String(format ?? '').split(/[\\/]/).filter(Boolean);
const TRACK_TOKEN = /\{track(?::0+)?\}/gi; // FileNameBuilder.TrackRegex
const MEDIUM_TOKEN = /\{[- ._[(]*medium(?:[- ._]+(?:name|format))?(?::[a-z0-9+-]+)?[- ._)\]]*\}/i; // {medium:00}, {Medium Format}, {Medium Name}
const ORIGINAL_TOKEN = /\{original[- ._](?:title|filename)\}/i; // FileNameValidation.OriginalTokenRegex

/**
 * Works out the new Multi Disc Track Format from the naming config: the Standard Track Format with
 * "{medium:00}-" before the track number. Returns { format, depth } or { problem, suggestion }.
 * `depth` is how many path parts (below the artist folder) a single-disc file has.
 */
export function deriveFormat(config) {
  const standard = String(config.standardTrackFormat ?? '');
  const std = parts(standard);
  const suggestion = 'Settings → Media Management → Multi Disc Track Format: the Standard Track Format with {medium:00}- added just before the track number, and no disc folder.';
  const no = (problem) => ({ problem, suggestion });
  if (!std.length) return no('The Standard Track Format is empty.');
  if (ORIGINAL_TOKEN.test(standard)) return no('The Standard Track Format uses the original file name ({Original Title} or {Original Filename}), so there is no track number to put the disc number in front of.');
  if (MEDIUM_TOKEN.test(standard)) return no('The Standard Track Format already has a disc token ({medium}, {Medium Format} or {Medium Name}) in it.');
  const fileName = std[std.length - 1];
  const inName = fileName.match(TRACK_TOKEN) ?? [];
  const total = standard.match(TRACK_TOKEN) ?? [];
  if (inName.length !== 1 || total.length !== 1) return no(`The Standard Track Format should have exactly one track number ({track:00}) in the file name; it has ${total.length}${total.length !== inName.length ? ', not all in the file name' : ''}.`);
  const newName = fileName.replace(TRACK_TOKEN, (t) => `{medium:00}-${t}`);
  const format = [...std.slice(0, -1), newName].join('/');

  // Where the disc folders are now: the current multi-disc format must be the standard layout with
  // one disc folder just above the file (Lidarr's default shape), or already have none.
  const multi = parts(config.multiDiscTrackFormat);
  const discParts = multi.slice(0, -1).filter((p) => MEDIUM_TOKEN.test(p));
  if (discParts.length) {
    if (discParts.length > 1 || multi.length !== std.length + 1 || !MEDIUM_TOKEN.test(multi[multi.length - 2])) {
      return no(`The current Multi Disc Track Format ("${config.multiDiscTrackFormat}") puts the disc folder somewhere other than just above the file, so the tool can't tell disc folders apart safely. Suggested new format: "${format}".`);
    }
  } else if (multi.length !== std.length) {
    return no(`The current Multi Disc Track Format ("${config.multiDiscTrackFormat}") has a different number of folders from the Standard Track Format and no disc folder. Suggested new format: "${format}".`);
  }
  const albumFoldersDiffer = discParts.length ? multi.slice(0, -2).join('/') !== std.slice(0, -1).join('/') : multi.slice(0, -1).join('/') !== std.slice(0, -1).join('/');
  return { format, depth: std.length, albumFoldersDiffer };
}

// ---------- finding split albums ----------

const nfc = (p) => String(p ?? '').normalize('NFC');
const trimSlash = (p) => nfc(p).replace(/\/+$/, '');

/** Path parts below the artist folder, or null when the file isn't inside it. */
const below = (path, artistPath) => {
  const root = trimSlash(artistPath);
  const p = nfc(path);
  return root && p.startsWith(`${root}/`) ? p.slice(root.length + 1).split('/') : null;
};

/**
 * Looks at one artist's track files. A file is in a disc folder when it sits one folder deeper than
 * the Standard Track Format puts it; that folder is the disc folder. Returns per album:
 * { albumId, files, discFolders: Set, odd: Set (folders Jellyfin won't see as discs), albumFolder }.
 */
export function findDiscFolders(files, artistPath, depth) {
  const byAlbum = new Map();
  for (const f of files ?? []) {
    if (!(f.albumId > 0)) continue;
    const segs = below(f.path, artistPath);
    if (!segs || segs.length !== depth + 1) continue;
    const disc = segs[segs.length - 2];
    if (!byAlbum.has(f.albumId)) byAlbum.set(f.albumId, { albumId: f.albumId, discFolders: new Set(), odd: new Set(), albumFolders: new Set() });
    const a = byAlbum.get(f.albumId);
    a.discFolders.add(disc);
    a.albumFolders.add(segs.slice(0, -2).join('/'));
    if (!jellyfinSeesDisc(disc)) a.odd.add(disc);
  }
  for (const a of byAlbum.values()) a.files = (files ?? []).filter((f) => f.albumId === a.albumId);
  return [...byAlbum.values()];
}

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
      const err = new Fail(`Lidarr answered ${res.status} to ${method} /api/v1${path.split('?')[0]}: ${redact(text.slice(0, 300)) || res.statusText}`);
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

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const yearOf = (album) => (album?.releaseDate ? String(album.releaseDate).slice(0, 4) : '????');
const quoteList = (set) => [...set].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).map((s) => `"${s}"`).join(', ');
const NAMING_FIELDS = ['id', 'renameTracks', 'replaceIllegalCharacters', 'colonReplacementFormat', 'standardTrackFormat', 'multiDiscTrackFormat', 'artistFolderFormat'];

// ---------- planning ----------

async function findAlbums(lidarr, depth) {
  const [artists, albums] = await Promise.all([lidarr('GET', '/artist'), lidarr('GET', '/album')]);
  const albumById = new Map((albums ?? []).map((a) => [a.id, a]));
  const withFiles = (artists ?? []).filter((a) => a.path && (a.statistics?.trackFileCount ?? 1) > 0);
  const fileLists = await pool(withFiles, 4, (a) => lidarr('GET', `/trackfile?artistId=${a.id}`));
  const affected = [];
  const recognised = [];
  withFiles.forEach((artist, i) => {
    for (const found of findDiscFolders(fileLists[i], artist.path, depth)) {
      const entry = { ...found, artist, album: albumById.get(found.albumId) ?? { id: found.albumId, title: `(album #${found.albumId})` } };
      (found.odd.size ? affected : recognised).push(entry);
    }
  });
  const order = (a, b) => String(a.artist.artistName).localeCompare(String(b.artist.artistName)) || String(a.album.title).localeCompare(String(b.album.title));
  return { affected: affected.sort(order), recognised: recognised.sort(order), artistCount: withFiles.length };
}

// ---------- main ----------

export async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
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

  const config = await lidarr('GET', '/config/naming');
  if (!config || typeof config !== 'object' || !('standardTrackFormat' in config)) throw new Fail("Lidarr's naming settings didn't come back as expected (GET /api/v1/config/naming).");
  console.log('Lidarr naming settings now (Settings → Media Management):');
  console.log(`  Rename Tracks:            ${config.renameTracks ? 'on' : 'off'}`);
  console.log(`  Standard Track Format:    ${config.standardTrackFormat}`);
  console.log(`  Multi Disc Track Format:  ${config.multiDiscTrackFormat}`);
  console.log(`  Artist Folder Format:     ${config.artistFolderFormat}\n`);

  const derived = deriveFormat(config);
  if (derived.problem) {
    console.log(`These formats are unusual, so the tool won't work out a new Multi Disc Track Format by itself:\n  ${derived.problem}`);
    console.log(`What it would suggest instead: ${derived.suggestion}`);
    console.log('\nNothing was changed.');
    return 1;
  }
  const same = derived.format === config.multiDiscTrackFormat;
  if (same) console.log(`The Multi Disc Track Format already keeps all discs in the album folder:\n  ${derived.format}\n`);
  else {
    console.log('Proposed Multi Disc Track Format (all discs in the album folder, disc number before the track number):');
    console.log(`  now: ${config.multiDiscTrackFormat}`);
    console.log(`  new: ${derived.format}`);
    const proposed = { ...config, multiDiscTrackFormat: derived.format };
    const q = new URLSearchParams(NAMING_FIELDS.map((k) => [k, String(proposed[k] ?? '')]));
    const example = await lidarr('GET', `/config/naming/examples?${q}`).catch(() => null);
    if (example?.multiDiscTrackExample) console.log(`  Lidarr's own example of the new format: ${example.multiDiscTrackExample}`);
    if (derived.albumFoldersDiffer) console.log('  Note: the album folder part differs between your two formats now; the new format uses the Standard one, so these albums also get the same album folder name as single-disc albums.');
    console.log('');
  }
  console.log('Jellyfin counts a subfolder as a disc only when its name starts with cd, digital media, disc, disk, vol, volume, part or act followed by a number ("CD 01", "Disc 2"). Albums whose disc folders are named like that already show once and are left alone.\n');

  const { affected, recognised, artistCount } = await findAlbums(lidarr, derived.depth);
  printPlan(affected, recognised, artistCount);

  if (!config.renameTracks) {
    console.log('\nRename Tracks is off in Lidarr (Settings → Media Management), so Lidarr keeps original file names and can\'t move these files into one folder.');
    console.log('The tool doesn\'t turn it on, because that would change how every future download is named. Turn it on in Lidarr yourself if you want that, then run this again.');
    if (applying) console.log('\nNothing was changed.');
    return applying ? 1 : 0;
  }
  if (!affected.length) {
    console.log(same ? '\nNothing to merge.' : '\nNothing to merge, so nothing was changed. (New multi-disc downloads will still get disc folders until the Multi Disc Track Format is changed.)');
    return 0;
  }

  if (!applying) {
    console.log("\nLidarr's Preview Rename (Organize) works from the current naming settings, so right now it shows nothing to move for these albums. With --apply the tool changes the format first, then shows Lidarr's own preview for each artist before renaming.");
    console.log(`Before applying, a ZFS snapshot is a good idea, on the Proxmox host: ${SNAPSHOT}`);
    console.log('\nNothing was changed. To merge these albums, run again with --apply.');
    return 0;
  }

  const phrase = `merge ${plural(affected.length, 'album')}`;
  const byArtist = groupByArtist(affected);
  console.log(
    `\n${same ? '' : 'This changes only the Multi Disc Track Format in Lidarr (every other naming setting stays as it is). Then, '}` +
      `for each of ${plural(byArtist.length, 'artist')}, one at a time, it shows Lidarr's rename preview for the albums above and has Lidarr rename only those albums' files.` +
      ' Files are moved, never deleted, and their tags aren\'t changed. It stops at the first error.' +
      ` Other albums and artists aren't touched. A ZFS snapshot first is a good idea (on the Proxmox host: ${SNAPSHOT}).`,
  );
  const answer = (await ask(`Type "${phrase}" to go ahead, or anything else to cancel: `)).trim();
  if (answer !== phrase) {
    console.log('\nCancelled. Nothing was changed.');
    return 1;
  }
  console.log('');

  if (!same) {
    try {
      await changeFormat(lidarr, config, derived.format);
    } catch (err) {
      console.log(`Changing the Multi Disc Track Format failed: ${err.message}\nNo files were moved.`);
      return 1;
    }
    console.log(`Multi Disc Track Format changed to: ${derived.format}\n`);
  }

  let done = 0;
  for (const [i, group] of byArtist.entries()) {
    const prefix = `[${i + 1}/${byArtist.length}]`;
    console.log(`${prefix} ${group.artist.artistName}`);
    try {
      done += await mergeArtist(lidarr, group, derived.depth);
    } catch (err) {
      console.log(`    FAILED: ${err.message}`);
      console.log(`\nStopped at the first error. ${plural(done, 'album')} merged; the remaining artists were not touched.${same ? '' : ' The new Multi Disc Track Format stays in place; running the tool again carries on from here.'}`);
      return 1;
    }
  }

  console.log(`\nDone: ${plural(done, 'album')} merged into one folder each.`);
  console.log('Next, in Jellyfin: Dashboard → Libraries → Scan All Libraries. A normal scan is right here (files moved, tags unchanged); no metadata refresh needed.');
  console.log('On Jellyfin 12.2, play counts and favourites on the songs should carry over, because the tags are unchanged. Each album should then show once.');
  return 0;
}

function groupByArtist(affected) {
  const map = new Map();
  for (const a of affected) {
    if (!map.has(a.artist.id)) map.set(a.artist.id, { artist: a.artist, albums: [] });
    map.get(a.artist.id).albums.push(a);
  }
  return [...map.values()];
}

/** PUT the full naming config back with only multiDiscTrackFormat changed, then check it stuck. */
async function changeFormat(lidarr, config, format) {
  await lidarr('PUT', '/config/naming', { ...config, multiDiscTrackFormat: format });
  const after = await lidarr('GET', '/config/naming');
  const changed = NAMING_FIELDS.filter((k) => k !== 'multiDiscTrackFormat' && after?.[k] !== config[k]);
  if (after?.multiDiscTrackFormat !== format) throw new Fail(`Lidarr still shows "${after?.multiDiscTrackFormat}".`);
  if (changed.length) throw new Fail(`Other naming settings changed too (${changed.join(', ')}); check Settings → Media Management in Lidarr.`);
}

/** One artist: Lidarr's preview for the affected albums, rename those files, wait, re-check. Returns albums merged. */
async function mergeArtist(lidarr, group, depth) {
  const { artist, albums } = group;
  const current = (await lidarr('GET', `/trackfile?artistId=${artist.id}`)) ?? [];
  const otherPaths = new Set(current.map((f) => nfc(f.path)));
  const files = [];
  for (const a of albums) {
    const label = `${a.album.title} (${yearOf(a.album)})`;
    const albumFiles = current.filter((f) => f.albumId === a.albumId);
    const preview = ((await lidarr('GET', `/rename?artistId=${artist.id}&albumId=${a.albumId}`)) ?? []).filter((p) => albumFiles.some((f) => f.id === p.trackFileId));
    const moving = new Set(preview.map((p) => p.trackFileId));
    const stuck = albumFiles.filter((f) => !moving.has(f.id) && below(f.path, artist.path)?.length === depth + 1);
    if (stuck.length) throw new Fail(`${label}: ${plural(stuck.length, 'file')} in a disc folder ${stuck.length === 1 ? "isn't" : "aren't"} in Lidarr's rename preview (usually a file not linked to a track), e.g. ${stuck[0].path}. Nothing was renamed for this artist; check the album in Lidarr.`);
    const targets = new Set();
    for (const p of preview) {
      const segs = below(p.newPath, artist.path);
      if (!segs || segs.length !== depth) throw new Fail(`${label}: Lidarr would move ${p.existingPath} to ${p.newPath}, which isn't directly in an album folder. Nothing was renamed for this artist.`);
      const t = nfc(p.newPath);
      if (targets.has(t)) throw new Fail(`${label}: two files would get the same name (${p.newPath}). Nothing was renamed for this artist.`);
      if (otherPaths.has(t)) throw new Fail(`${label}: ${p.newPath} is already another file in Lidarr. Nothing was renamed for this artist.`);
      targets.add(t);
    }
    console.log(`    ${label}: ${plural(preview.length, 'file')} to move, from ${quoteList(a.discFolders)}`);
    const rel = (p) => below(p, artist.path)?.join('/') ?? p;
    for (const p of [...preview].sort((x, y) => x.existingPath.localeCompare(y.existingPath)).slice(0, 2)) console.log(`      ${rel(p.existingPath)}\n        → ${rel(p.newPath)}`);
    if (preview.length > 2) console.log(`      ...and ${preview.length - 2} more`);
    files.push(...preview.map((p) => ({ id: p.trackFileId, newPath: nfc(p.newPath), albumId: a.albumId })));
  }
  if (!files.length) return 0;

  const command = await lidarr('POST', '/command', { name: 'RenameFiles', artistId: artist.id, files: files.map((f) => f.id) });
  const finished = await waitForCommand(lidarr, command);
  const m = /(\d+)\s+selected track files? renamed/i.exec(finished.message ?? '');

  // Re-check: every album out of its disc folders, every file where the preview said.
  const after = (await lidarr('GET', `/trackfile?artistId=${artist.id}`)) ?? [];
  const byId = new Map(after.map((f) => [f.id, f]));
  const notMoved = files.filter((f) => nfc(byId.get(f.id)?.path) !== f.newPath);
  const split = findDiscFolders(after, artist.path, depth).filter((x) => albums.some((a) => a.albumId === x.albumId));
  if (notMoved.length || split.length) {
    const what = split.length ? `still split: ${split.map((x) => `${albums.find((a) => a.albumId === x.albumId).album.title} (${quoteList(x.discFolders)})`).join('; ')}` : `${plural(notMoved.length, 'file')} not where the preview said`;
    throw new Fail(`Lidarr renamed ${m ? m[1] : 'some'} of ${files.length} files, ${what}. Lidarr skips a file when one already exists at the new place or it can't write there; see Lidarr → System → Logs.`);
  }
  console.log(`    Renamed ${plural(files.length, 'file')}; ${albums.length === 1 ? 'the album is' : `${albums.length} albums are`} now in one folder${albums.length === 1 ? '' : ' each'}.`);
  return albums.length;
}

async function waitForCommand(lidarr, command) {
  if (!command?.id) throw new Fail("Lidarr didn't accept the rename command.");
  const deadline = Date.now() + COMMAND_WAIT_MS;
  let current = command;
  for (;;) {
    const s = String(current.status ?? '').toLowerCase();
    if (s === 'completed') return current;
    if (['failed', 'aborted', 'cancelled', 'orphaned'].includes(s)) throw new Fail(`Lidarr's rename ${s}${current.message ? `: ${current.message}` : ''}.`);
    if (Date.now() > deadline) throw new Fail(`Lidarr's rename didn't finish within ${COMMAND_WAIT_MS / 60000} minutes; check Lidarr → System → Tasks.`);
    await sleep(POLL_MS);
    current = await lidarr('GET', `/command/${command.id}`);
  }
}

// ---------- printing ----------

function printPlan(affected, recognised, artistCount) {
  console.log(`Checked the files of ${plural(artistCount, 'artist')}.`);
  if (affected.length) {
    console.log(`\nAlbums split by disc folders Jellyfin doesn't recognise (${affected.length}):\n`);
    affected.forEach((a, i) => {
      const folders = [...a.albumFolders];
      console.log(`${String(i + 1).padStart(3)}. ${a.artist.artistName} — ${a.album.title} (${yearOf(a.album)})`);
      console.log(`     Folders:  ${quoteList(a.discFolders)}${a.odd.size < a.discFolders.size ? ` (not recognised: ${quoteList(a.odd)})` : ''}`);
      console.log(`     Plan:     move ${plural(a.files.length, 'file')} into ${folders.length === 1 ? `"${folders[0]}"` : 'the album folder'}, disc number added to each file name`);
    });
    const files = affected.reduce((n, a) => n + a.files.length, 0);
    const artists = new Set(affected.map((a) => a.artist.id)).size;
    console.log(`\nTotal: ${plural(affected.length, 'album')} by ${plural(artists, 'artist')}, ${plural(files, 'file')} to move.`);
  } else {
    console.log('\nNo albums are split by disc folders Jellyfin doesn\'t recognise.');
  }
  if (recognised.length) {
    console.log(`\nLeft alone, disc folders Jellyfin already recognises (${recognised.length}):`);
    for (const a of recognised) console.log(`  - ${a.artist.artistName} — ${a.album.title} (${yearOf(a.album)}): ${quoteList(a.discFolders)}`);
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
