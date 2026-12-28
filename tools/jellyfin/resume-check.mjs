#!/usr/bin/env node
// Read-only: explains why movies and episodes stay in a Jellyfin user's "Continue watching".
//
//   node tools/jellyfin/resume-check.mjs <jellyfin-username> [--env <path to .env>] [--days 60]
//
// Reads JELLYFIN_URL and JELLYFIN_ADMIN_API_KEY from server/.env (next to this script's repo), the file
// named by --env, or TWUANFLIX_ENV_FILE. Sends GET requests only; changes nothing. The key is never
// printed. Node 18+, no dependencies.
//
// What puts an item in Continue watching (GET /UserItems/Resume, what Jellyfin's home screen and
// Tailfin both use), checked in the Jellyfin source:
// - 10.9.11 / 10.10.7 (SqliteItemRepository): "playbackPositionTicks > 0" on the item's user data,
//   joined by user data key, so two items for the same episode share one row.
// - 10.11.x (BaseItemRepository): the item's *first* user data row has PlaybackPositionTicks > 0, while
//   saving only wrote the rows under the item's current keys. A row left under an older key could keep a
//   position for good.
// - 12.2 (BaseItemRepository.TranslateQuery IsResumable): any of the item's rows has
//   PlaybackPositionTicks > 0; every save also overwrites rows under older keys. Each version of a file
//   keeps its own position and the most recently played version is the one shown. Extras (trailers
//   etc.) are included (IncludeOwnedItems).
// - All versions: Played is NOT part of the rule. A watched item with a saved position stays. Marking
//   played (POST /UserPlayedItems) sets the position to 0 (resetPosition=true); playback progress and
//   stop reports never clear Played but do save a position (UserDataManager.UpdatePlayState: under
//   MinResumePct = 0, over MaxResumePct = watched + 0). Jellyfin itself sends a "stopped" with the last
//   known position when a playing session goes quiet for 5 minutes (SessionManager.CheckForIdlePlayback).
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const USAGE = 'Usage: node tools/jellyfin/resume-check.mjs <jellyfin-username> [--env <path>] [--days 60]';
const TIMEOUT_MS = 60_000;
const TICKS = 10_000_000;

class Fail extends Error {}

// ---------- arguments and settings ----------

function parseArgs(argv) {
  const out = { user: undefined, env: undefined, days: 60 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--env') out.env = argv[++i];
    else if (a.startsWith('--env=')) out.env = a.slice(6);
    else if (a === '--days') out.days = Number(argv[++i]);
    else if (a.startsWith('--days=')) out.days = Number(a.slice(7));
    else if (a === '-h' || a === '--help') throw new Fail(USAGE);
    else if (a.startsWith('--')) throw new Fail(`Unknown option ${a}. ${USAGE}`);
    else if (out.user === undefined) out.user = a;
    else throw new Fail(`Only one username, please. ${USAGE}`);
  }
  if (!out.user) throw new Fail(`Which Jellyfin user? ${USAGE}`);
  if (!Number.isFinite(out.days) || out.days < 1) throw new Fail('--days needs a number of days, e.g. --days 60.');
  return out;
}

function readEnvFile(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') throw new Fail(`Can't find ${path}. Run this from /opt/twuanflix (where server/.env lives), or pass --env.`);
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

function settings(envArg) {
  const here = dirname(fileURLToPath(import.meta.url));
  const path = envArg || process.env.TWUANFLIX_ENV_FILE || resolve(here, '..', '..', 'server', '.env');
  const env = readEnvFile(path);
  const url = (env.JELLYFIN_URL || '').replace(/\/+$/, '');
  const key = env.JELLYFIN_ADMIN_API_KEY || '';
  if (!url) throw new Fail(`JELLYFIN_URL isn't set in ${path}.`);
  if (!/^https?:\/\//i.test(url)) throw new Fail(`JELLYFIN_URL in ${path} should start with http:// or https://.`);
  if (!key) throw new Fail(`JELLYFIN_ADMIN_API_KEY isn't set in ${path}. Create one in Jellyfin → Dashboard → API Keys and put it there.`);
  return { url, key };
}

// ---------- Jellyfin (GET only) ----------

function jellyfinClient({ url, key }) {
  const redact = (s) => String(s).split(key).join('***');
  return async function get(path, params = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    const full = `${url}${path}${qs.size ? `?${qs}` : ''}`;
    let res;
    try {
      res = await fetch(full, {
        method: 'GET',
        // The one auth form every version 10.9–12.2 accepts for an API key.
        headers: { Authorization: `MediaBrowser Token="${key}"`, Accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      const why = err.name === 'TimeoutError' ? `no answer after ${TIMEOUT_MS / 1000}s` : err.cause?.code || err.cause?.message || err.message;
      throw new Fail(`Can't reach Jellyfin at ${url} (${redact(why)}). Check JELLYFIN_URL in server/.env.`);
    }
    const text = await res.text();
    if (res.status === 401 || res.status === 403) throw new Fail('Jellyfin refused the admin API key. Check JELLYFIN_ADMIN_API_KEY in server/.env.');
    if (!res.ok) {
      const err = new Fail(`Jellyfin answered ${res.status} to GET ${path}: ${redact(text.slice(0, 200)) || res.statusText}`);
      err.status = res.status;
      throw err;
    }
    if (!text) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      throw new Fail(`${url} answered, but not like Jellyfin's API. Check JELLYFIN_URL in server/.env.`);
    }
  };
}

// An optional read: a missing endpoint or permission just skips that check.
const optional = (p) => p.catch((err) => {
  if (err instanceof Fail && err.status) return undefined;
  throw err;
});

// ---------- helpers ----------

const normId = (id) => String(id ?? '').replace(/-/g, '').toLowerCase();
const normName = (s) => String(s ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const pad = (n) => String(n ?? '?').padStart(2, '0');
const clock = (ticks) => {
  const s = Math.round((ticks ?? 0) / TICKS), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
};
const day = (iso) => (iso ? String(iso).replace('T', ' ').slice(0, 16) : 'never');
const label = (x) =>
  x.Type === 'Episode'
    ? `${x.SeriesName ?? '?'} S${pad(x.ParentIndexNumber)}E${pad(x.IndexNumber)}${x.IndexNumberEnd ? `-E${pad(x.IndexNumberEnd)}` : ''} "${x.Name}"`
    : `${x.Name}${x.ProductionYear ? ` (${x.ProductionYear})` : ''}${x.Type !== 'Movie' ? ` [${x.Type}]` : ''}`;
const epKey = (x) => `${normName(x.SeriesName)}|${x.ParentIndexNumber ?? '?'}|${x.IndexNumber ?? '?'}`;
const chunks = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));

// Plugins that sync watched state or progress with another service can write it back.
const SYNC_PLUGIN = /trakt|simkl|anilist|myanimelist|\bmal\b|shoko|kodi\s*sync|letterboxd|jellyseerr.*sync|watch\s*sync|nextpvr/i;

// ---------- main ----------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const get = jellyfinClient(settings(args.env));
  const out = (s = '') => console.log(s);

  const info = await optional(get('/System/Info'));
  const users = await get('/Users');
  const user = users.find((u) => u.Name?.toLowerCase() === args.user.toLowerCase());
  if (!user) throw new Fail(`No Jellyfin user called "${args.user}". Users on this server: ${users.map((u) => u.Name).join(', ')}.`);
  const config = await optional(get('/System/Configuration'));
  const minPct = config?.MinResumePct ?? 5, maxPct = config?.MaxResumePct ?? 90, minDur = config?.MinResumeDurationSeconds ?? 300;

  out(`Jellyfin ${info?.Version ?? '(version unknown)'} · user "${user.Name}"${user.Policy?.IsAdministrator ? ' (admin)' : ''}`);
  out(`Resume rules: under ${minPct}% = not started, over ${maxPct}% = watched, videos shorter than ${minDur}s never get a resume point.`);
  if (user.Policy?.EnableUserPreferenceAccess === false) out('Note: this account may not change its own settings (EnableUserPreferenceAccess off), so "Remove from Continue watching" in Tailfin will be refused.');
  const excludes = user.Configuration?.LatestItemsExcludes ?? [];
  if (excludes.length) out(`Note: ${excludes.length} librar${excludes.length === 1 ? 'y is' : 'ies are'} hidden from this user's home rows (LatestItemsExcludes).`);
  out();

  const resume = (await get('/UserItems/Resume', {
    userId: user.Id, mediaTypes: 'Video', Limit: 200, Fields: 'Path,ProviderIds,MediaSources,DateCreated', EnableUserData: true, EnableImages: false, EnableTotalRecordCount: false,
  }))?.Items ?? [];
  if (!resume.length) {
    out(`"${user.Name}" has nothing in Continue watching right now.`);
    out('If you still see items on a phone or TV, that app is signed in as a different Jellyfin user, or is showing an old copy of the list.');
    return;
  }
  const resumeIds = new Set(resume.map((x) => normId(x.Id)));

  // Other copies: the same episode (series name + season + episode) or movie (name + year, or same
  // TMDb/IMDb id) under a different item id, in any library this user can see.
  const others = new Map(); // normId -> item
  const seriesNames = [...new Set(resume.filter((x) => x.Type === 'Episode').map((x) => x.SeriesName).filter(Boolean))];
  for (const name of seriesNames) {
    const found = (await optional(get('/Items', { userId: user.Id, Recursive: true, IncludeItemTypes: 'Series', SearchTerm: name, Fields: 'Path', EnableImages: false, Limit: 50 })))?.Items ?? [];
    const ids = new Set([...found.filter((s) => normName(s.Name) === normName(name)).map((s) => s.Id), ...resume.filter((x) => x.SeriesName === name && x.SeriesId).map((x) => x.SeriesId)]);
    for (const sid of ids) {
      const eps = (await optional(get(`/Shows/${sid}/Episodes`, { userId: user.Id, Fields: 'Path,ProviderIds', EnableUserData: true, EnableImages: false })))?.Items ?? [];
      for (const e of eps) if (!resumeIds.has(normId(e.Id))) others.set(normId(e.Id), e);
    }
  }
  for (const m of resume.filter((x) => x.Type === 'Movie')) {
    const found = (await optional(get('/Items', { userId: user.Id, Recursive: true, IncludeItemTypes: 'Movie', SearchTerm: m.Name, Fields: 'Path,ProviderIds', EnableUserData: true, EnableImages: false, Limit: 50 })))?.Items ?? [];
    for (const f of found) if (!resumeIds.has(normId(f.Id))) others.set(normId(f.Id), f);
  }
  const sameMovie = (a, b) =>
    (normName(a.Name) === normName(b.Name) && (a.ProductionYear ?? 0) === (b.ProductionYear ?? 0)) ||
    ['Tmdb', 'Imdb'].some((k) => a.ProviderIds?.[k] && a.ProviderIds[k] === b.ProviderIds?.[k]);
  const copiesOf = (x) => {
    const pool = [...resume.filter((r) => normId(r.Id) !== normId(x.Id)), ...others.values()];
    return pool.filter((o) =>
      (x.Path && o.Path && x.Path === o.Path) ||
      (x.Type === 'Episode' && o.Type === 'Episode' && epKey(o) === epKey(x)) ||
      (x.Type === 'Movie' && o.Type === 'Movie' && sameMovie(x, o)));
  };

  // The same items as every other user sees them.
  const otherUsers = users.filter((u) => u.Id !== user.Id);
  const byUser = new Map(); // userName -> Map(normId -> UserData)
  for (const u of otherUsers) {
    const m = new Map();
    for (const part of chunks(resume.map((x) => x.Id), 50)) {
      const r = await optional(get('/Items', { userId: u.Id, Ids: part.join(','), EnableUserData: true, EnableImages: false, Fields: 'Path' }));
      for (const it of r?.Items ?? []) m.set(normId(it.Id), it.UserData ?? {});
    }
    byUser.set(u.Name, m);
  }

  // Who is playing what right now, and who last stopped each item (activity log).
  const sessions = (await optional(get('/Sessions'))) ?? [];
  const nowPlaying = new Map();
  for (const s of sessions) if (s.NowPlayingItem?.Id) nowPlaying.set(normId(s.NowPlayingItem.Id), [...(nowPlaying.get(normId(s.NowPlayingItem.Id)) ?? []), s]);
  const minDate = new Date(Date.now() - args.days * 86_400_000).toISOString();
  const lastStop = new Map(); // normId -> entry (newest first from the server)
  let activityOk = false;
  for (let start = 0; start < 20_000; start += 1000) {
    const page = await optional(get('/System/ActivityLog/Entries', { startIndex: start, limit: 1000, minDate, hasUserId: true }));
    if (!page) break;
    activityOk = true;
    for (const e of page.Items ?? []) {
      if (!e.ItemId || !/VideoPlaybackStopped/i.test(e.Type ?? '')) continue;
      const id = normId(e.ItemId);
      if (resumeIds.has(id) && !lastStop.has(id) && (!e.UserId || normId(e.UserId) === normId(user.Id))) lastStop.set(id, e);
    }
    if ((page.Items ?? []).length < 1000) break;
  }
  const plugins = (await optional(get('/Plugins'))) ?? [];
  const syncPlugins = plugins.filter((p) => SYNC_PLUGIN.test(p.Name ?? ''));

  // ---------- per item ----------
  const counts = { watchedWithPosition: 0, nearEnd: 0, copies: 0, copyWatched: 0, otherUserWatched: 0, playingNow: 0, extras: 0, versions: 0 };
  out(`Continue watching for "${user.Name}": ${resume.length} item${resume.length === 1 ? '' : 's'} (most recent first)`);
  out('');
  resume.forEach((x, i) => {
    const d = x.UserData ?? {};
    const pct = d.PlayedPercentage ?? (x.RunTimeTicks ? (d.PlaybackPositionTicks / x.RunTimeTicks) * 100 : undefined);
    out(`${i + 1}. ${label(x)}`);
    out(`   id ${x.Id} · Played ${d.Played ? 'YES' : 'no'} · at ${clock(d.PlaybackPositionTicks)} of ${clock(x.RunTimeTicks)}${pct !== undefined ? ` (${pct.toFixed(0)}%)` : ''} · play count ${d.PlayCount ?? 0} · last played ${day(d.LastPlayedDate)}`);
    out(`   ${x.Path ?? '(no path)'}`);
    const flags = [];
    if (d.Played && d.PlaybackPositionTicks > 0) {
      counts.watchedWithPosition++;
      flags.push('WATCHED BUT HAS A RESUME POINT: it was marked watched, then something saved a position again (started again, or a player that was still open or paused reported its place). Jellyfin keeps any item with a position here, watched or not.');
    }
    if (!d.Played && pct !== undefined && pct >= Math.max(70, maxPct - 20)) {
      counts.nearEnd++;
      flags.push(`NEARLY FINISHED: stopped at ${pct.toFixed(0)}%, under the ${maxPct}% Jellyfin needs to count it as watched.`);
    }
    if (x.ExtraType || !['Movie', 'Episode'].includes(x.Type)) {
      counts.extras++;
      flags.push(`NOT THE MOVIE ITSELF: this is ${x.ExtraType ? `an extra (${x.ExtraType})` : `a ${x.Type}`}; marking the movie or show watched doesn't touch it.`);
    }
    if ((x.MediaSources?.length ?? 0) > 1) {
      counts.versions++;
      flags.push(`${x.MediaSources.length} VERSIONS of this file; each keeps its own resume point (12.x).`);
    }
    const copies = copiesOf(x);
    if (copies.length) {
      counts.copies++;
      if (copies.some((c) => c.UserData?.Played)) counts.copyWatched++;
      flags.push(`OTHER COPIES (different item id, same ${x.Type === 'Episode' ? 'episode' : 'movie'} or file):`);
      for (const c of copies) flags.push(`   - id ${c.Id} · Played ${c.UserData?.Played ? 'YES' : 'no'} · at ${clock(c.UserData?.PlaybackPositionTicks)} · ${c.Path ?? '(no path)'}`);
    }
    for (const [name, m] of byUser) {
      const o = m.get(normId(x.Id));
      if (o?.Played && !d.Played) {
        counts.otherUserWatched++;
        flags.push(`MARKED WATCHED BY "${name}", not by "${user.Name}".`);
      }
    }
    const playing = nowPlaying.get(normId(x.Id)) ?? [];
    if (playing.length) counts.playingNow++;
    for (const s of playing) {
      flags.push(`OPEN RIGHT NOW on ${s.DeviceName ?? '?'} (${s.Client ?? '?'}, user ${s.UserName ?? '?'})${s.PlayState?.IsPaused ? ', paused' : ''}, last check-in ${day(s.LastPlaybackCheckIn)}. That player will save its position again.`);
    }
    const st = lastStop.get(normId(x.Id));
    if (st) out(`   last stop in the activity log: ${day(st.Date)} · ${st.Name}`);
    for (const f of flags) out(`   ! ${f}`);
    out('');
  });

  // ---------- other users and summary ----------
  if (otherUsers.length) {
    out('Other users\' Continue watching (count):');
    for (const u of otherUsers) {
      const r = await optional(get('/UserItems/Resume', { userId: u.Id, mediaTypes: 'Video', Limit: 200, EnableImages: false, EnableUserData: false, EnableTotalRecordCount: false }));
      out(`   ${u.Name}: ${r?.Items?.length ?? '?'}`);
    }
    out('');
  }
  if (syncPlugins.length) out(`Plugins that sync watched state with another service: ${syncPlugins.map((p) => `${p.Name} ${p.Version ?? ''}`.trim()).join(', ')}. They can write watched state or progress back.\n`);
  if (!activityOk) out('(Couldn\'t read the activity log, so "last stop" lines are missing.)\n');

  out('Summary');
  const lines = [];
  if (counts.watchedWithPosition) lines.push(`${counts.watchedWithPosition} marked watched but still has a saved spot. A player saved a position after it was marked. Use "Remove from Continue watching" in Tailfin, and check the "last stop" line for which device keeps doing it.`);
  if (counts.nearEnd) lines.push(`${counts.nearEnd} stopped near the end (often in the credits), short of the ${maxPct}% that counts as watched. Mark them watched once; to avoid it, lower "Maximum resume percentage" (Dashboard → Playback → Resume).`);
  if (counts.copyWatched) lines.push(`${counts.copyWatched} has another copy that IS marked watched: you marked the other copy. Remove the duplicate file or library, or mark this one too.`);
  else if (counts.copies) lines.push(`${counts.copies} has another copy of the same episode or movie under a different id. Marking one copy doesn't mark the other; remove the duplicate (two files, or the same folder in two libraries).`);
  if (counts.otherUserWatched) lines.push(`${counts.otherUserWatched} is marked watched under a different Jellyfin user. Mark it watched while signed in as "${user.Name}".`);
  if (counts.playingNow) lines.push(`${counts.playingNow} is open in a player right now. Close it there first, or it saves its spot again.`);
  if (counts.extras) lines.push(`${counts.extras} is an extra or other video, not the movie or episode itself. Remove it from Continue watching directly.`);
  if (counts.versions) lines.push(`${counts.versions} has more than one version; each version has its own resume point.`);
  if (syncPlugins.length) lines.push(`A sync plugin is installed (${syncPlugins.map((p) => p.Name).join(', ')}); if items come back after you clear them, check its settings.`);
  if (!lines.length) lines.push('Nothing unusual: these items have a saved spot and are not marked watched. Mark them watched, or use "Remove from Continue watching" in Tailfin; if they come back, run this again and look at the "last stop" lines.');
  for (const l of lines) out(`- ${l}`);
}

main().catch((err) => {
  console.error(err instanceof Fail ? err.message : `Unexpected error: ${err?.stack ?? err}`);
  process.exit(1);
});
