// Client for Jellyseerr / Overseerr / Seerr (they share the same API).
import { APP_NAME } from './brand.js';
import { config } from './config.js';
import { requestJson, UpstreamError } from './http.js';
import type { TwuanflixUser } from './jellyfin.js';
import { normalizeId } from './jellyfin.js';

const TMDB_IMG = 'https://image.tmdb.org/t/p/w500';

// Seerr's media status codes (server/constants/media.ts, MediaStatus):
// 1 unknown, 2 pending, 3 processing, 4 partially available, 5 available,
// 6 blocklisted, 7 deleted. 6, 7 and anything newer map to 'none'.
//
// Processing (3) only means "approved and handed to Sonarr/Radarr". What is
// really happening comes from Seerr's download tracker, which copies the *arr
// queues into mediaInfo.downloadStatus once a minute. Each entry only carries
// the queue `status` (Sonarr/Radarr QueueStatus, camelCase): unknown, queued,
// paused, downloading, completed, failed, warning, delay,
// downloadClientUnavailable, fallback. A stalled torrent shows up as `warning`.
export type VideoAvailability =
  | 'none'
  | 'requested'
  | 'searching'
  | 'notFound'
  | 'downloading'
  | 'stuck'
  | 'partial'
  | 'available';

export interface DownloadState {
  availability: VideoAvailability;
  /** 0–1, only when availability is 'downloading' or 'stuck' and Seerr reports sizes. */
  progress?: number;
}

/** Processing this long with nothing in the download queue counts as "not found yet". */
export const NOT_FOUND_AFTER_MS = 3 * 24 * 60 * 60 * 1000;

// In the *arr queue but not handed to a download client: a found release held
// by a delay profile (delay, fallback) or a download client that is offline.
const NOT_GRABBED = new Set(['delay', 'fallback', 'downloadclientunavailable']);
// Grabbed but not making progress: failed, or warning (stalled, errored, missing files).
const STUCK = new Set(['failed', 'warning']);

const queueStatus = (d: any) => String(d?.status ?? '').toLowerCase();

/**
 * Seerr DownloadingItem[] entries, optionally only those for one season's episodes.
 * Sonarr sends `episode: null` for queue items it can't tie to an episode, and Seerr drops
 * Sonarr's top-level seasonNumber, so entries without a season count for every season
 * (best effort: the show is downloading something, we just can't tell which season).
 */
function queueEntries(downloadStatus: unknown, seasonNumber?: number): any[] {
  if (!Array.isArray(downloadStatus)) return [];
  return downloadStatus.filter((d) => {
    if (!d || typeof d !== 'object') return false;
    if (seasonNumber === undefined) return true;
    const sn = d.episode?.seasonNumber;
    return typeof sn !== 'number' || sn === seasonNumber;
  });
}

/** Overall progress; season packs appear once per episode with the same downloadId, so count each once. */
function downloadProgress(items: any[]): number | undefined {
  const seen = new Set<string>();
  let size = 0;
  let left = 0;
  for (const d of items) {
    const key = d.downloadId ? String(d.downloadId) : undefined;
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    if (typeof d.size !== 'number' || typeof d.sizeLeft !== 'number' || d.size <= 0) continue;
    size += d.size;
    left += Math.min(Math.max(d.sizeLeft, 0), d.size);
  }
  return size > 0 ? Math.round(((size - left) / size) * 1000) / 1000 : undefined;
}

const withProgress = (availability: VideoAvailability, items: any[]): DownloadState => {
  const progress = downloadProgress(items);
  return progress === undefined ? { availability } : { availability, progress };
};

/** True when `since` (an ISO date from Seerr) is more than NOT_FOUND_AFTER_MS ago. */
function olderThanNotFound(since: unknown, now: number): boolean {
  const t = typeof since === 'string' || since instanceof Date ? new Date(since).getTime() : NaN;
  return Number.isFinite(t) && now - t > NOT_FOUND_AFTER_MS;
}

/**
 * Maps a Seerr status code plus its download entries to what Twuanflix shows.
 * `since` is when the item last changed in Seerr (media/season `updatedAt`), used for 'notFound'.
 */
export function availabilityFor(
  status: unknown,
  downloadStatus?: unknown,
  opts: { seasonNumber?: number; since?: unknown; now?: number } = {},
): DownloadState {
  switch (status) {
    case 2:
      return { availability: 'requested' };
    case 3: {
      const entries = queueEntries(downloadStatus, opts.seasonNumber);
      if (entries.length === 0) {
        return { availability: olderThanNotFound(opts.since, opts.now ?? Date.now()) ? 'notFound' : 'searching' };
      }
      const grabbed = entries.filter((d) => !NOT_GRABBED.has(queueStatus(d)));
      // Only held/pending releases: something was found, so it is still "searching", never "not found".
      if (grabbed.length === 0) return { availability: 'searching' };
      const healthy = grabbed.filter((d) => !STUCK.has(queueStatus(d)));
      // Any healthy download wins.
      return healthy.length > 0 ? withProgress('downloading', healthy) : withProgress('stuck', grabbed);
    }
    case 4:
      return { availability: 'partial' };
    case 5:
      return { availability: 'available' };
    default:
      return { availability: 'none' };
  }
}

/**
 * Status for a whole title. Uses the non-4K fields; Twuanflix never requests 4K.
 * Seerr saves the media row (bumping `updatedAt`) when an approval sets it to processing,
 * and media is the one object present on search, details and request results.
 */
const mediaState = (media: any, fallbackSince?: unknown): DownloadState =>
  availabilityFor(media?.status, media?.downloadStatus, { since: media?.updatedAt ?? fallbackSince });

const REQUEST_STATUS: Record<number, string> = {
  1: 'pending',
  2: 'approved',
  3: 'declined',
  4: 'failed',
  5: 'completed',
};

// Seerr rejects some characters unless they are percent-encoded.
const encodeQuery = (q: string) =>
  encodeURIComponent(q).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

function seerr<T>(path: string, init: { method?: string; body?: unknown; asUser?: number } = {}) {
  return requestJson<T>('Jellyseerr', `${config.seerrUrl}/api/v1${path}`, {
    method: init.method,
    body: init.body,
    headers: {
      'X-Api-Key': config.seerrApiKey!,
      // Makes Seerr treat the call as that user, so their permissions,
      // quotas and auto-approve settings apply.
      ...(init.asUser ? { 'X-Api-User': String(init.asUser) } : {}),
    },
  });
}

export interface VideoResult {
  tmdbId: number;
  mediaType: 'movie' | 'tv';
  title: string;
  year?: number;
  overview?: string;
  posterUrl?: string;
  availability: VideoAvailability;
  /** 0–1 download progress, present only while availability is 'downloading' or 'stuck'. */
  progress?: number;
  /** Jellyfin item id (32 lowercase hex) of the non-4K copy, only when Seerr says it is in the library. */
  jellyfinId?: string;
}

/**
 * The Jellyfin item id Seerr keeps on its Media entity (`jellyfinMediaId`, server/entity/Media.ts).
 * Seerr's Jellyfin scanner sets it from the item's `Id`; it is null on Plex servers and for titles
 * never scanned. Emby servers use the same column for Emby's numeric ids, so anything that isn't a
 * Jellyfin id (32 hex) is dropped. Only sent for partially available (4) or available (5): Seerr's
 * availability sync keeps a stale id on deleted media that is still processing.
 * `jellyfinMediaId4k` is ignored; Twuanflix never deals in 4K.
 */
function jellyfinIdFor(media: any): { jellyfinId?: string } {
  if (media?.status !== 4 && media?.status !== 5) return {};
  const raw = media?.jellyfinMediaId;
  if (typeof raw !== 'string') return {};
  const id = normalizeId(raw);
  return /^[0-9a-f]{32}$/.test(id) ? { jellyfinId: id } : {};
}

function toVideoResult(r: any): VideoResult {
  const date: string | undefined = r.releaseDate ?? r.firstAirDate;
  return {
    tmdbId: r.id,
    mediaType: r.mediaType,
    title: r.title ?? r.name,
    year: date ? Number(date.slice(0, 4)) || undefined : undefined,
    overview: r.overview,
    posterUrl: r.posterPath ? TMDB_IMG + r.posterPath : undefined,
    ...mediaState(r.mediaInfo),
    ...jellyfinIdFor(r.mediaInfo),
  };
}

export async function searchVideo(term: string): Promise<VideoResult[]> {
  const res = await seerr<{ results: any[] }>(`/search?query=${encodeQuery(term)}&page=1`);
  return res.results.filter((r) => r.mediaType === 'movie' || r.mediaType === 'tv').map(toVideoResult);
}

// MediaRequestStatus (server/constants/media.ts).
const REQ_PENDING = 1;
const REQ_APPROVED = 2;
const REQ_FAILED = 4;
// Request statuses that still hold their seasons. Seerr refuses to re-request seasons on any
// non-4K request that isn't declined or completed (MediaRequest.request, "existingSeasons").
const ACTIVE_REQUEST = new Set([REQ_PENDING, REQ_APPROVED, REQ_FAILED]);
// SeasonRequest statuses that are done with: declined (3) or completed (5).
const SEASON_REQUEST_DONE = new Set([3, 5]);

/**
 * The active non-4K requests on a title (`mediaInfo.requests`, loaded by Seerr's movie/tv
 * details routes for every user). Seerr only creates `mediaInfo.seasons[]` rows from a
 * Sonarr or Jellyfin scan, so right after a request this is the only record of which
 * seasons were asked for.
 */
const activeRequests = (media: any): any[] =>
  (Array.isArray(media?.requests) ? media.requests : []).filter(
    (q: any) => q && !q.is4k && ACTIVE_REQUEST.has(q.status),
  );

/**
 * Status from requests alone, for a title or season that Seerr's scans haven't caught up with.
 * Approved wins over failed wins over pending. Returns undefined when nothing is requested.
 */
function requestState(
  requests: any[],
  downloadStatus: unknown,
  opts: { seasonNumber?: number; mediaSince?: unknown },
): DownloadState | undefined {
  const relevant =
    opts.seasonNumber === undefined
      ? requests
      : requests.filter((q) =>
          (Array.isArray(q.seasons) ? q.seasons : []).some(
            (s: any) => s?.seasonNumber === opts.seasonNumber && !SEASON_REQUEST_DONE.has(s.status),
          ),
        );
  if (relevant.length === 0) return undefined;
  const approved = relevant.filter((q) => q.status === REQ_APPROVED);
  if (approved.length > 0) {
    // Handed to Sonarr/Radarr: same rules as Seerr's "processing", timed from the approval.
    const since =
      approved
        .map((q) => q.updatedAt ?? q.createdAt)
        .filter((t): t is string => typeof t === 'string')
        .sort()
        .pop() ?? opts.mediaSince;
    return availabilityFor(3, downloadStatus, { seasonNumber: opts.seasonNumber, since });
  }
  // Sending to Sonarr/Radarr failed; Seerr still won't take a new request for it, so it needs the admin.
  if (relevant.some((q) => q.status === REQ_FAILED)) return { availability: 'stuck' };
  return { availability: 'requested' };
}

export async function videoDetails(mediaType: 'movie' | 'tv', tmdbId: number) {
  const r = await seerr<any>(`/${mediaType}/${tmdbId}`);
  const media = r.mediaInfo;
  const requests = activeRequests(media);
  const base = toVideoResult({ ...r, mediaType });
  // Media status still "unknown" (or deleted) while a request exists: trust the request.
  // Blocklisted (6) stays 'none' on purpose.
  const showFromRequest =
    base.availability === 'none' && media?.status !== 6
      ? requestState(requests, media?.downloadStatus, { mediaSince: media?.updatedAt })
      : undefined;
  return {
    ...base,
    ...showFromRequest,
    seasons:
      mediaType === 'tv'
        ? (r.seasons ?? [])
            .filter((s: any) => s.seasonNumber > 0)
            .map((s: any) => {
              const info = media?.seasons?.find((m: any) => m.seasonNumber === s.seasonNumber);
              // Season status, and "downloading" only if a queue entry is for this season's episodes.
              let state = availabilityFor(info?.status, media?.downloadStatus, {
                seasonNumber: s.seasonNumber,
                since: info?.updatedAt ?? media?.updatedAt,
              });
              // No scanned season status yet (or unknown/deleted): fall back to the request for it.
              if (state.availability === 'none' && info?.status !== 6) {
                state =
                  requestState(requests, media?.downloadStatus, {
                    seasonNumber: s.seasonNumber,
                    mediaSince: media?.updatedAt,
                  }) ?? state;
              }
              return { seasonNumber: s.seasonNumber, name: s.name, episodeCount: s.episodeCount, ...state };
            })
        : undefined,
  };
}

// Jellyfin user id (normalized) -> Seerr user id
const userMap = new Map<string, number>();
/** userMap keys filled by seerrUserId's username fallback rather than a Jellyfin id match. */
const nameMatched = new Set<string>();

/** Reloads every Seerr user into userMap. Seerr's ids may have dashes or other case, so normalize. */
async function loadSeerrUsers(): Promise<any[]> {
  const res = await seerr<{ results: any[] }>('/user?take=1000');
  for (const u of res.results) {
    if (u.jellyfinUserId) {
      const id = normalizeId(u.jellyfinUserId);
      userMap.set(id, u.id);
      nameMatched.delete(id);
    }
  }
  return res.results;
}

/**
 * The Seerr id for a Jellyfin user, or undefined if Seerr doesn't have them. Matches by Jellyfin id only
 * (normalized; never by name) and never imports. A cache miss reloads Seerr's user list (GET /user).
 */
export async function findSeerrUserId(user: { id: string; name: string }): Promise<number | undefined> {
  requireSeerr();
  const id = normalizeId(user.id);
  if (!id) return undefined;
  const cached = nameMatched.has(id) ? undefined : userMap.get(id);
  if (cached) return cached;
  await loadSeerrUsers();
  return nameMatched.has(id) ? undefined : userMap.get(id);
}

async function seerrUserId(user: TwuanflixUser): Promise<number> {
  const cached = userMap.get(user.id);
  if (cached) return cached;
  const results = await loadSeerrUsers();
  const found =
    userMap.get(user.id) ??
    results.find((u) => (u.jellyfinUsername ?? u.username)?.toLowerCase() === user.name.toLowerCase())?.id;
  if (!found) {
    throw Object.assign(
      new Error(
        `${user.name} doesn't have a Jellyseerr account yet. Sign in to Jellyseerr once, or ask the admin to import Jellyfin users.`,
      ),
      { statusCode: 409 },
    );
  }
  if (found !== userMap.get(user.id)) nameMatched.add(user.id);
  userMap.set(user.id, found);
  return found;
}

export async function requestVideo(
  user: TwuanflixUser,
  body: { mediaType: 'movie' | 'tv'; tmdbId: number; seasons?: number[] | 'all' },
) {
  const asUser = await seerrUserId(user);
  const res = await seerr<any>('/request', {
    method: 'POST',
    asUser,
    body: {
      mediaType: body.mediaType,
      mediaId: body.tmdbId,
      ...(body.mediaType === 'tv' ? { seasons: body.seasons ?? 'all' } : {}),
    },
  });
  return { id: res.id, status: REQUEST_STATUS[res.status] ?? 'pending' };
}

function requestOrMediaState(r: any): DownloadState {
  const state = mediaState(r.media, r.updatedAt ?? r.createdAt);
  if (state.availability !== 'none' || r.media?.status === 6) return state;
  return requestState(activeRequests({ requests: [r] }), r.media?.downloadStatus, { mediaSince: r.media?.updatedAt }) ?? state;
}

export async function myVideoRequests(user: TwuanflixUser) {
  const asUser = await seerrUserId(user);
  const res = await seerr<{ results: any[] }>(`/request?take=30&sort=added&requestedBy=${asUser}`);
  const mine = res.results.filter((r) => r.requestedBy?.id === asUser);
  return Promise.all(
    mine.map(async (r) => {
      const mediaType = r.type as 'movie' | 'tv';
      const tmdbId = r.media?.tmdbId;
      let details: VideoResult | undefined;
      try {
        details = toVideoResult({ ...(await seerr<any>(`/${mediaType}/${tmdbId}`)), mediaType });
      } catch {
        // Title lookup failed; still show the request.
      }
      return {
        id: r.id,
        mediaType,
        tmdbId,
        title: details?.title ?? `TMDB #${tmdbId}`,
        year: details?.year,
        posterUrl: details?.posterUrl,
        status: REQUEST_STATUS[r.status] ?? 'pending',
        // The request's own media object carries status and downloadStatus; if the media
        // status was reset to unknown while this request is still open, go by the request.
        ...requestOrMediaState(r),
        // The request's own media row is the Media entity, so it carries jellyfinMediaId too.
        ...jellyfinIdFor(r.media),
        createdAt: r.createdAt,
      };
    }),
  );
}

// ---- Invites: import a Jellyfin user into Seerr and give them request limits ----
// Checked against Seerr v3.5.1 and develop (seerr-team/seerr, seerr-api.yml; server/routes/user/index.ts,
// server/routes/user/usersettings.ts, server/entity/User.ts). These calls use the API key with no
// X-Api-User, so Seerr acts as its admin (user 1); that's what lets it manage other users.

function requireSeerr() {
  if (!config.seerrUrl || !config.seerrApiKey) {
    throw Object.assign(new Error(`Jellyseerr isn't set up on the ${APP_NAME} server (SEERR_URL / SEERR_API_KEY).`), {
      statusCode: 503,
    });
  }
}

/**
 * A Seerr call for the invite flow failed. Returns an UpstreamError (keeping Seerr's status, so the
 * server's error handler passes 4xx through and shows 5xx as 502) with a message that reads on its own.
 */
function inviteError(what: string, err: unknown, status = 502): UpstreamError {
  const detail =
    err instanceof UpstreamError
      ? err.message.replace(/^Jellyseerr: /, '')
      : err instanceof Error
        ? err.message
        : String(err);
  const out = new UpstreamError('Jellyseerr', err instanceof UpstreamError ? err.status : status, '');
  out.message = detail ? `${what}: ${detail}` : what;
  return out;
}

/**
 * Makes sure a Jellyfin user exists in Seerr and returns their Seerr id.
 * Seerr (`POST /user/import-from-jellyfin`) gives a new user the "Default Permissions" from
 * Settings > Users, and its reply lists only users it just created, so an already-imported
 * user is looked up in the user list instead.
 */
export async function importJellyfinUser(jellyfinUserId: string): Promise<{ seerrUserId: number }> {
  requireSeerr();
  const id = normalizeId(jellyfinUserId);
  if (!/^[0-9a-f]{32}$/.test(id)) {
    throw Object.assign(new Error(`"${jellyfinUserId}" isn't a Jellyfin user id.`), { statusCode: 400 });
  }
  const what = "Couldn't add this account to Jellyseerr";
  let importError: unknown;
  try {
    // Seerr 3.2+ normalizes the id itself; older versions compare it exactly with Jellyfin's
    // /Users Id, which Jellyfin sends in this same form (32 lowercase hex, no dashes).
    const created = await seerr<any[]>('/user/import-from-jellyfin', {
      method: 'POST',
      body: { jellyfinUserIds: [id] },
    });
    const mine = (Array.isArray(created) ? created : []).find(
      (u) => u?.jellyfinUserId && normalizeId(String(u.jellyfinUserId)) === id,
    );
    if (typeof mine?.id === 'number') {
      userMap.set(id, mine.id);
      return { seerrUserId: mine.id };
    }
  } catch (err) {
    // May already exist (e.g. an older Seerr that stored the id in another format); check before failing.
    importError = err;
  }
  try {
    await loadSeerrUsers();
  } catch (err) {
    throw inviteError(what, importError ?? err);
  }
  const existing = userMap.get(id);
  if (existing) return { seerrUserId: existing };
  if (importError) throw inviteError(what, importError);
  throw inviteError(what, "Jellyseerr can't see that Jellyfin user. Check Jellyseerr's Jellyfin connection and try again.");
}

export interface SeerrQuotaSettings { movieLimit?: number; movieDays?: number; tvLimit?: number; tvDays?: number } // undefined = Seerr's global default

// Global defaults that GET settings/main adds; POST doesn't take them.
const GLOBAL_QUOTA_FIELDS = ['globalMovieQuotaDays', 'globalMovieQuotaLimit', 'globalTvQuotaDays', 'globalTvQuotaLimit'];

function quotaValue(name: string, v: number | undefined): number | null {
  if (v === undefined) return null; // null clears the override; Seerr then uses its global default
  if (!Number.isInteger(v) || v < 0) {
    throw Object.assign(new Error(`${name} must be a whole number of 0 or more.`), { statusCode: 400 });
  }
  return v;
}

/**
 * Sets a user's own movie/TV request limits. In Seerr a limit of 0 means unlimited, and days is
 * a rolling window ("requests made in the last N days"); with no days, every request ever counts.
 * POST /user/{id}/settings/main replaces the whole general-settings form (username, locale,
 * regions, language, watchlist sync), so this reads it, changes the four quota fields and writes it back.
 */
export async function setUserQuotas(seerrUserId: number, quotas: SeerrQuotaSettings): Promise<void> {
  requireSeerr();
  const next = {
    movieQuotaLimit: quotaValue('movieLimit', quotas.movieLimit),
    movieQuotaDays: quotaValue('movieDays', quotas.movieDays),
    tvQuotaLimit: quotaValue('tvLimit', quotas.tvLimit),
    tvQuotaDays: quotaValue('tvDays', quotas.tvDays),
  };
  const what = "Couldn't set this account's request limits in Jellyseerr";
  const path = `/user/${seerrUserId}/settings/main`;
  let current: Record<string, unknown>;
  try {
    current = await seerr<Record<string, unknown>>(path);
  } catch (err) {
    throw inviteError(what, err);
  }
  const body: Record<string, unknown> = { ...current, ...next };
  for (const k of GLOBAL_QUOTA_FIELDS) delete body[k];
  let saved: Record<string, unknown>;
  try {
    await seerr(path, { method: 'POST', body });
    saved = await seerr<Record<string, unknown>>(path);
  } catch (err) {
    throw inviteError(what, err);
  }
  // Seerr skips quota changes, without an error, for users with Manage Users (they ignore quotas
  // anyway) and for the admin account itself. Its reply leaves quotas out, so read them back.
  const same = (Object.keys(next) as (keyof typeof next)[]).every((k) => (saved[k] ?? null) === next[k]);
  if (!same) {
    throw Object.assign(
      new Error(`${what}: Jellyseerr didn't save them. Accounts with "Manage Users" or admin rights have no limits.`),
      { statusCode: 409 },
    );
  }
}

export interface SeerrQuotaStatus { movie: { limit?: number; days?: number; used: number; remaining?: number }; tv: { limit?: number; days?: number; used: number; remaining?: number } }

/**
 * Request limits in effect for a user (`GET /user/{id}/quota`) and how many are used.
 * No `limit` means unlimited (Seerr reports 0, including for Manage Users/admin accounts).
 * TV counts seasons, not shows. Declined requests don't count.
 */
export async function userQuotaStatus(seerrUserId: number): Promise<SeerrQuotaStatus> {
  requireSeerr();
  let res: any;
  try {
    res = await seerr<any>(`/user/${seerrUserId}/quota`);
  } catch (err) {
    throw inviteError("Couldn't read this account's request limits from Jellyseerr", err);
  }
  const positive = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);
  const part = (q: any): SeerrQuotaStatus['movie'] => {
    const limit = positive(q?.limit);
    const used = typeof q?.used === 'number' && q.used > 0 ? q.used : 0;
    const out: SeerrQuotaStatus['movie'] = { used };
    if (limit !== undefined) {
      out.limit = limit;
      out.remaining = typeof q?.remaining === 'number' ? Math.max(0, q.remaining) : Math.max(0, limit - used);
    }
    const days = positive(q?.days);
    if (days !== undefined) out.days = days;
    return out;
  };
  return { movie: part(res?.movie), tv: part(res?.tv) };
}
