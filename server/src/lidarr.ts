// Lidarr client: music lookup, adding artists/albums, and checking progress.
import { APP_NAME, PROJECT_URL } from './brand.js';
import { config } from './config.js';
import { requestJson } from './http.js';

/** Calls Lidarr's v1 API with the server's key. Exported for other server modules. */
export function lidarr<T>(path: string, init: { method?: string; body?: unknown; timeoutMs?: number; onBody?: (bytes: number) => void } = {}) {
  return requestJson<T>('Lidarr', `${config.lidarrUrl}/api/v1${path}`, {
    ...init,
    headers: { 'X-Api-Key': config.lidarrApiKey! },
  });
}

export interface MusicResult {
  kind: 'artist' | 'album';
  foreignId: string; // MusicBrainz id
  title: string;
  artistName: string;
  foreignArtistId: string;
  year?: number;
  albumType?: string;
  disambiguation?: string;
  imageUrl?: string;
  inLidarr: boolean;
  /** Albums only: MusicBrainz secondary types such as Live, Compilation, Remix. */
  secondaryTypes?: string[];
  /** Artist detail only. */
  overview?: string;
}

// Image URLs must work on the phone, so only absolute http(s) URLs ever leave the server.
// For anything Lidarr tracks (id != 0), MediaCoverService.ConvertToLocalUrls rewrites `url` to a path
// on Lidarr itself ("/MediaCover/Albums/<id>/cover.jpg?lastWrite=…", needs Lidarr's address and key).
// If the item has no images yet (e.g. albums an artist refresh has just added), it fills them from
// Lidarr's disk cache with `remoteUrl` set to a local file path. Lookups of untracked items get a
// relative "/MediaCoverProxy/…" `url`. So `url` is never usable, and `remoteUrl` only when it's http(s).
const absolute = (u: unknown): string | undefined =>
  typeof u === 'string' && /^https?:\/\//i.test(u) ? u : undefined;

function pickImage(images: any[] | undefined, preferred: string[]): string | undefined {
  for (const type of preferred) {
    for (const img of images ?? []) {
      if (img?.coverType === type && absolute(img.remoteUrl)) return img.remoteUrl;
    }
  }
  return undefined;
}

/** Cover Art Archive front cover for a release group; may 404 when nobody has uploaded one. */
const coverArtArchive = (releaseGroupId?: string) =>
  releaseGroupId ? `https://coverartarchive.org/release-group/${releaseGroupId}/front-250` : undefined;

// Artist photos seen in lookups, by MusicBrainz id. Once an artist is added, Lidarr's copy can have
// no usable image until its refresh downloads covers; this keeps the page from losing the photo.
const ARTIST_IMAGE_CACHE_MS = 6 * 60 * 60 * 1000;
const ARTIST_IMAGE_CACHE_MAX = 500;
const artistImageCache = new Map<string, { at: number; url: string }>();

function rememberArtistImage(r: MusicResult) {
  if (!r.imageUrl) return;
  artistImageCache.delete(r.foreignArtistId);
  if (artistImageCache.size >= ARTIST_IMAGE_CACHE_MAX) artistImageCache.delete(artistImageCache.keys().next().value!);
  artistImageCache.set(r.foreignArtistId, { at: Date.now(), url: r.imageUrl });
}

function withArtistImage(r: MusicResult): MusicResult {
  if (r.imageUrl) {
    rememberArtistImage(r);
    return r;
  }
  const hit = artistImageCache.get(r.foreignArtistId);
  return hit && Date.now() - hit.at < ARTIST_IMAGE_CACHE_MS ? { ...r, imageUrl: hit.url } : r;
}

const artistToResult = (a: any): MusicResult =>
  withArtistImage({
    kind: 'artist',
    foreignId: a.foreignArtistId,
    title: a.artistName,
    artistName: a.artistName,
    foreignArtistId: a.foreignArtistId,
    disambiguation: a.disambiguation || undefined,
    imageUrl: absolute(a.remotePoster) ?? pickImage(a.images, ['poster', 'fanart', 'banner']),
    inLidarr: Boolean(a.id),
  });

const albumToResult = (a: any): MusicResult => ({
  kind: 'album',
  foreignId: a.foreignAlbumId,
  title: a.title,
  artistName: a.artist?.artistName ?? '',
  foreignArtistId: a.artist?.foreignArtistId ?? a.foreignArtistId,
  year: a.releaseDate ? Number(String(a.releaseDate).slice(0, 4)) || undefined : undefined,
  albumType: a.albumType,
  disambiguation: a.disambiguation || undefined,
  imageUrl: absolute(a.remoteCover) ?? pickImage(a.images, ['cover', 'disc']) ?? coverArtArchive(a.foreignAlbumId),
  inLidarr: Boolean(a.id),
});

const normName = (v: string) =>
  v
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/^the\s+/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/**
 * Music search: artists and albums from Lidarr's lookup (its metadata service, backed by MusicBrainz).
 *
 * Lidarr's artist lookup misses some smaller artists even when its album lookup finds their
 * releases (seen with "Showing Teeth": singles found, artist not). So:
 * 1. artists credited on the album results are added as artist results;
 * 2. if still no artist matches the search by name, MusicBrainz's own artist search is asked
 *    (rate-limited, cached, and skipped if it's slow).
 */
export async function searchMusic(term: string): Promise<MusicResult[]> {
  const q = encodeURIComponent(term);
  const [artists, albums] = await Promise.all([
    lidarr<any[]>(`/artist/lookup?term=${q}`).catch(() => []),
    lidarr<any[]>(`/album/lookup?term=${q}`).catch(() => []),
  ]);
  const artistResults = artists.slice(0, 8).map(artistToResult);
  const seen = new Set(artistResults.map((r) => r.foreignArtistId));

  for (const album of albums.slice(0, 15)) {
    const a = album.artist;
    if (!a?.foreignArtistId || !a.artistName || seen.has(a.foreignArtistId)) continue;
    seen.add(a.foreignArtistId);
    artistResults.push(artistToResult(a));
  }

  const wanted = normName(term);
  const nameMatches = (name: string) => {
    const n = normName(name);
    return n === wanted || n.startsWith(wanted) || wanted.startsWith(n);
  };
  if (wanted.length >= 3 && !artistResults.some((r) => nameMatches(r.artistName))) {
    for (const a of await musicBrainzArtistSearch(term)) {
      if (seen.has(a.foreignArtistId) || !nameMatches(a.artistName)) continue;
      seen.add(a.foreignArtistId);
      artistResults.push(a);
    }
  }

  return [...artistResults, ...albums.slice(0, 15).map(albumToResult)];
}

// Which root folder / profiles to add new music with.
let defaults: { rootFolderPath: string; qualityProfileId: number; metadataProfileId: number } | undefined;

async function addDefaults() {
  if (defaults) return defaults;
  const [roots, quality, metadata] = await Promise.all([
    lidarr<any[]>('/rootfolder'),
    lidarr<any[]>('/qualityprofile'),
    lidarr<any[]>('/metadataprofile'),
  ]);
  const root = roots.find((r) => r.path === config.lidarrRootFolder) ?? roots[0];
  if (!root) throw new Error('Lidarr has no root folder configured');
  defaults = {
    rootFolderPath: root.path,
    qualityProfileId: config.lidarrQualityProfileId ?? root.defaultQualityProfileId ?? quality[0]?.id,
    metadataProfileId: config.lidarrMetadataProfileId ?? root.defaultMetadataProfileId ?? metadata[0]?.id,
  };
  return defaults;
}

async function existingArtist(foreignArtistId: string): Promise<any | undefined> {
  const res = await lidarr<any[]>(`/artist?mbId=${foreignArtistId}`);
  return res.find((a) => a.foreignArtistId === foreignArtistId);
}

/**
 * Monitors an artist that's already in Lidarr (PUT /artist/editor only changes the fields sent).
 * Lidarr's RSS sync rejects releases for unmonitored artists even when the album is monitored
 * (DecisionEngine/Specifications/RssSync/MonitoredAlbumSpecification.cs), and MissingAlbumSearch
 * skips them, so a requested album needs its artist monitored too.
 */
async function monitorArtist(artist: any, monitorNewItems?: 'all') {
  if (artist.monitored && (!monitorNewItems || artist.monitorNewItems === monitorNewItems)) return;
  await lidarr('/artist/editor', {
    method: 'PUT',
    body: { artistIds: [artist.id], monitored: true, ...(monitorNewItems ? { monitorNewItems } : {}) },
  });
}

/**
 * "Request every album": the whole artist, all albums monitored, new releases too, and a search.
 * If the artist is already in Lidarr (e.g. added earlier for one album), its albums get monitored
 * and a missing-album search runs, instead of silently doing nothing.
 */
export async function addArtist(foreignArtistId: string): Promise<void> {
  const existing = await existingArtist(foreignArtistId);
  if (existing) {
    await monitorArtist(existing, 'all');
    const albums = await lidarr<any[]>(`/album?artistId=${existing.id}`);
    const unmonitored = albums.filter((a) => !a.monitored).map((a) => a.id);
    if (unmonitored.length) {
      await lidarr('/album/monitor', { method: 'PUT', body: { albumIds: unmonitored, monitored: true } });
    }
    // Searches monitored albums without files, for monitored artists, skipping ones already queued
    // (IndexerSearch/AlbumSearchService.cs, Execute(MissingAlbumSearchCommand)).
    await lidarr('/command', { method: 'POST', body: { name: 'MissingAlbumSearch', artistId: existing.id } });
    return;
  }
  const [lookup] = await lidarr<any[]>(`/artist/lookup?term=lidarr:${foreignArtistId}`);
  if (!lookup) throw new Error("Lidarr's music database doesn't have this artist yet, so it can't be requested. Try again in a few days.");
  await lidarr('/artist', {
    method: 'POST',
    body: {
      ...lookup,
      ...(await addDefaults()),
      monitored: true,
      monitorNewItems: 'all',
      addOptions: { monitor: 'all', searchForMissingAlbums: true },
    },
  });
}

/**
 * Adds a single album and searches for it. The album and its artist end up monitored; the artist's
 * other albums stay unmonitored and new releases aren't monitored automatically.
 *
 * New artist (verified in Lidarr develop source, src/NzbDrone.Core/Music):
 * - POST /album adds the artist without a refresh, inserts the album (monitored as sent), then
 *   queues an artist refresh. After the refresh's disk scan, ArtistScannedHandler applies the
 *   artist's addOptions via AlbumMonitoredService.SetAlbumMonitoredStatus to EVERY album of the
 *   artist, including the one just added. `monitor: 'none'` therefore unmonitored the requested
 *   album, and AddArtistService also sets the artist itself unmonitored when monitor is None.
 * - `albumsToMonitor` (foreign album ids) takes precedence over `monitor`: listed albums are
 *   monitored, the rest unmonitored. `monitor: 'unknown'` (the model default) keeps the artist
 *   monitored. `searchForMissingAlbums` then queues MissingAlbumSearch after monitoring is applied,
 *   which only covers monitored albums of monitored artists, i.e. just this one. (AddAlbumService
 *   clears the album's own searchForNewAlbum in that case, so it doesn't search twice.)
 * All of this runs inside Lidarr after POST returns, so there's nothing to poll for here.
 */
export async function addAlbum(foreignAlbumId: string): Promise<void> {
  const existing = await lidarr<any[]>(`/album?foreignAlbumId=${foreignAlbumId}`).catch(() => []);
  const album = existing.find((a) => a.foreignAlbumId === foreignAlbumId);
  if (album) {
    // GET /album doesn't embed the artist (AlbumController.GetAlbums → MapToResource(..., false)).
    await monitorArtist(await lidarr<any>(`/artist/${album.artistId}`));
    await lidarr('/album/monitor', { method: 'PUT', body: { albumIds: [album.id], monitored: true } });
    await lidarr('/command', { method: 'POST', body: { name: 'AlbumSearch', albumIds: [album.id] } });
    return;
  }

  const [lookup] = await lidarr<any[]>(`/album/lookup?term=lidarr:${foreignAlbumId}`);
  if (!lookup) throw new Error('Album not found in MusicBrainz');
  const d = await addDefaults();
  let artist = await existingArtist(lookup.artist.foreignArtistId);
  if (artist) {
    // Album not in Lidarr yet (often filtered out by the metadata profile). It's added as a manual
    // album, so later refreshes keep it; the album's searchForNewAlbum flag drives the search.
    await monitorArtist(artist);
    artist = { ...artist, monitored: true };
  } else {
    artist = {
      ...lookup.artist,
      ...d,
      monitored: true,
      monitorNewItems: 'none',
      addOptions: { monitor: 'unknown', albumsToMonitor: [foreignAlbumId], searchForMissingAlbums: true },
    };
  }
  await lidarr('/album', {
    method: 'POST',
    body: { ...lookup, artist, monitored: true, addOptions: { searchForNewAlbum: true } },
  });
}

// ---- Artist page: one artist's albums, so people can request a single album ----

/** Lidarr (or its metadata service) couldn't be reached or answered with an error. */
export class MusicUnavailableError extends Error {}

export interface ArtistDiscography {
  artist: MusicResult;
  albums: MusicResult[];
  /** True when the album list came from a fallback search and may be missing albums. */
  incomplete?: boolean;
}

const newestFirst = (a: { date?: string }, b: { date?: string }) => (b.date ?? '').localeCompare(a.date ?? '');
const yearOf = (date?: string) => (date ? Number(date.slice(0, 4)) || undefined : undefined);

/**
 * An artist and their albums. Read-only: never adds or changes anything in Lidarr.
 * - Artist already in Lidarr: Lidarr's own album list (it reflects the server's metadata profile).
 *   An album counts as `inLidarr` only if it's monitored, so unmonitored ones can still be requested.
 * - Artist not in Lidarr: Lidarr's artist lookup doesn't return albums (Lidarr's v1 ArtistResource
 *   has no album list), so the albums come from MusicBrainz, the same data Lidarr's metadata uses.
 * Returns undefined when the artist doesn't exist.
 */
export async function artistDiscography(foreignArtistId: string): Promise<ArtistDiscography | undefined> {
  let existing: any;
  try {
    existing = await existingArtist(foreignArtistId);
  } catch (err) {
    throw new MusicUnavailableError(`Lidarr: ${(err as Error).message}`);
  }
  if (existing) {
    const raw = await lidarr<any[]>(`/album?artistId=${existing.id}`).catch((err) => {
      throw new MusicUnavailableError(`Lidarr: ${(err as Error).message}`);
    });
    const albums = raw
      .map((a) => ({ date: a.releaseDate as string | undefined, r: lidarrAlbumToResult(a, existing) }))
      .sort(newestFirst)
      .map((x) => x.r);
    return { artist: { ...artistToResult(existing), overview: existing.overview || undefined }, albums };
  }

  // Not in Lidarr. The lookup goes through Lidarr's metadata service, which can be slow or down.
  const [lookup, groups] = await Promise.all([
    lidarr<any[]>(`/artist/lookup?term=lidarr:${foreignArtistId}`).catch((err) => {
      throw new MusicUnavailableError(`Lidarr lookup: ${(err as Error).message}`);
    }),
    musicBrainzReleaseGroups(foreignArtistId).catch(() => undefined),
  ]);
  let found = lookup.find((a) => a.foreignArtistId === foreignArtistId);
  // Lidarr's metadata service doesn't know every artist MusicBrainz does (search can find them
  // through MusicBrainz directly). Use MusicBrainz's name and details for the page instead.
  if (!found && groups) {
    const mb = await musicBrainzArtist(foreignArtistId).catch(() => undefined);
    if (mb) found = { artistName: mb.name, foreignArtistId, disambiguation: mb.disambiguation };
  }
  if (!found) return undefined;
  const artist: MusicResult = { ...artistToResult(found), overview: found.overview || undefined };

  if (groups) {
    const albums = groups
      .map((g) => ({
        date: g.date,
        r: {
          kind: 'album',
          foreignId: g.id,
          title: g.title,
          artistName: artist.artistName,
          foreignArtistId,
          year: yearOf(g.date),
          albumType: g.primaryType,
          secondaryTypes: g.secondaryTypes,
          disambiguation: g.disambiguation || undefined,
          imageUrl: coverArtArchive(g.id),
          inLidarr: false, // the artist isn't in Lidarr, so none of their albums are
        } satisfies MusicResult,
      }))
      .sort(newestFirst)
      .map((x) => x.r);
    return { artist, albums };
  }

  // MusicBrainz unreachable: fall back to Lidarr's album search by name. It returns at most ~10
  // results (the metadata service's default limit), so flag the list as incomplete.
  const searched = await lidarr<any[]>(`/album/lookup?term=${encodeURIComponent(found.artistName)}`).catch(() => []);
  const albums = searched
    .filter((a) => (a.artist?.foreignArtistId ?? a.foreignArtistId) === foreignArtistId)
    .map((a) => ({ date: a.releaseDate as string | undefined, r: { ...albumToResult(a), secondaryTypes: a.secondaryTypes } }))
    .sort(newestFirst)
    .map((x) => x.r);
  return { artist, albums, incomplete: true };
}

function lidarrAlbumToResult(a: any, artist: any): MusicResult {
  return {
    ...albumToResult({ ...a, artist }),
    secondaryTypes: a.secondaryTypes?.length ? a.secondaryTypes : undefined,
    inLidarr: Boolean(a.id && a.monitored),
  };
}

// ---- MusicBrainz (isolated: only used for the album list of artists not yet in Lidarr) ----
// Rules (musicbrainz.org/doc/MusicBrainz_API/Rate_Limiting): about 1 request per second per IP,
// and a meaningful User-Agent with contact info, or requests get refused (503/403).
export const MB_URL = (process.env.MUSICBRAINZ_URL || 'https://musicbrainz.org').replace(/\/+$/, '');
export const MB_USER_AGENT = `${APP_NAME}/0.1 ( ${PROJECT_URL} )`;
const MB_GAP_MS = 1100;
const MB_MAX_PAGES = 3; // 100 per page: enough for nearly every artist
const MB_CACHE_MS = 6 * 60 * 60 * 1000;
const MB_CACHE_MAX = 300;

interface ReleaseGroup {
  id: string;
  title: string;
  primaryType: string;
  secondaryTypes?: string[];
  disambiguation?: string;
  date?: string;
}

let mbNextSlot = 0;
/** Waits for our turn so calls to MusicBrainz are at least MB_GAP_MS apart, even when concurrent. Exported so
 * every MusicBrainz caller in this server shares the one limit. */
export async function mbTurn() {
  const now = Date.now();
  const start = Math.max(now, mbNextSlot);
  mbNextSlot = start + MB_GAP_MS;
  if (start > now) await new Promise((r) => setTimeout(r, start - now));
}

const mbCache = new Map<string, { at: number; groups: ReleaseGroup[] }>();

/** Release groups credited to an artist with at least one official release (MusicBrainz's website default). */
async function musicBrainzReleaseGroups(artistMbid: string): Promise<ReleaseGroup[]> {
  const hit = mbCache.get(artistMbid);
  if (hit && Date.now() - hit.at < MB_CACHE_MS) return hit.groups;

  const groups: ReleaseGroup[] = [];
  for (let page = 0; page < MB_MAX_PAGES; page++) {
    await mbTurn();
    const res = await requestJson<any>(
      'MusicBrainz',
      `${MB_URL}/ws/2/release-group?artist=${artistMbid}&release-group-status=website-default` +
        `&limit=100&offset=${page * 100}&fmt=json`,
      { headers: { 'User-Agent': MB_USER_AGENT } },
    );
    const batch: any[] = res['release-groups'] ?? [];
    for (const g of batch) {
      groups.push({
        id: g.id,
        title: g.title,
        primaryType: g['primary-type'] || 'Other',
        secondaryTypes: g['secondary-types']?.length ? g['secondary-types'] : undefined,
        disambiguation: g.disambiguation,
        date: g['first-release-date'] || undefined,
      });
    }
    if (batch.length < 100 || groups.length >= (res['release-group-count'] ?? 0)) break;
  }

  if (mbCache.size >= MB_CACHE_MAX) mbCache.delete(mbCache.keys().next().value!);
  mbCache.set(artistMbid, { at: Date.now(), groups });
  return groups;
}

/** One artist's name and disambiguation (musicbrainz.org/doc/MusicBrainz_API: GET /ws/2/artist/<mbid>). */
async function musicBrainzArtist(artistMbid: string): Promise<{ name: string; disambiguation?: string } | undefined> {
  await mbTurn();
  const res = await requestJson<any>('MusicBrainz', `${MB_URL}/ws/2/artist/${artistMbid}?fmt=json`, {
    headers: { 'User-Agent': MB_USER_AGENT },
  });
  return res?.name ? { name: res.name, disambiguation: res.disambiguation || undefined } : undefined;
}

const MB_SEARCH_TIMEOUT_MS = 2500;
const mbSearchCache = new Map<string, { at: number; results: MusicResult[] }>();

/**
 * MusicBrainz artist search, for artists Lidarr's lookup misses. Only strong matches (score 90+).
 * Returns [] rather than slowing search down: if our turn in the rate limit plus the request takes
 * longer than MB_SEARCH_TIMEOUT_MS, or MusicBrainz fails, search goes on without it.
 * Shape: musicbrainz.org/doc/MusicBrainz_API/Search (artist: id, name, score, disambiguation).
 */
async function musicBrainzArtistSearch(term: string): Promise<MusicResult[]> {
  const key = normName(term);
  const hit = mbSearchCache.get(key);
  if (hit && Date.now() - hit.at < MB_CACHE_MS) return hit.results;

  const lookup = (async () => {
    await mbTurn();
    const res = await requestJson<any>(
      'MusicBrainz',
      `${MB_URL}/ws/2/artist?query=${encodeURIComponent(`artist:"${term.replace(/"/g, '')}"`)}&limit=5&fmt=json`,
      { headers: { 'User-Agent': MB_USER_AGENT } },
    );
    const results: MusicResult[] = (res.artists ?? [])
      .filter((a: any) => a.id && a.name && Number(a.score) >= 90)
      .map((a: any) =>
        withArtistImage({
          kind: 'artist',
          foreignId: a.id,
          title: a.name,
          artistName: a.name,
          foreignArtistId: a.id,
          disambiguation: a.disambiguation || undefined,
          inLidarr: false,
        }),
      );
    if (mbSearchCache.size >= MB_CACHE_MAX) mbSearchCache.delete(mbSearchCache.keys().next().value!);
    mbSearchCache.set(key, { at: Date.now(), results });
    return results;
  })().catch(() => [] as MusicResult[]);

  const timeout = new Promise<MusicResult[]>((r) => setTimeout(() => r([]), MB_SEARCH_TIMEOUT_MS));
  return Promise.race([lookup, timeout]);
}

export type MusicProgress = 'searching' | 'downloading' | 'stuck' | 'partial' | 'available';

interface QueueIds {
  albumIds: Set<number>;
  artistIds: Set<number>;
}

/** Lidarr ids (not MusicBrainz ids) of albums and artists in Lidarr's download queue, by health. */
export interface MusicQueue {
  /** Healthy entries: downloading, queued in the client, or held back by a delay profile. */
  downloading: QueueIds;
  /** Entries that won't finish without a person stepping in. */
  stuck: QueueIds;
}

// Lidarr source (develop), enums serialized camelCase by STJson's JsonStringEnumConverter:
// - status = the download client's DownloadItemStatus (queued, paused, downloading, completed, failed,
//   warning), or for pending releases the PendingReleaseReason (delay, downloadClientUnavailable,
//   fallback). Clients report stalls as "warning": qBittorrent stalledDL "The download is stalled
//   with no connections", missingFiles, errors; Transmission/others on a client error string.
// - trackedDownloadStatus (ok, warning, error): Lidarr's own view; TrackedDownloadService.Warn()
//   sets warning, e.g. "Unable to parse albums from title", import problems.
// - trackedDownloadState (TrackedDownloads/TrackedDownload.cs): failed/blocked/ignored ones below.
const STUCK_STATUS = new Set(['failed', 'warning', 'downloadclientunavailable']);
const STUCK_TRACKED_STATUS = new Set(['warning', 'error']);
const STUCK_STATES = new Set(['downloadfailed', 'downloadfailedpending', 'importblocked', 'importfailed', 'ignored']);
const lower = (v: unknown) => String(v ?? '').toLowerCase();

export function isStuckQueueRecord(r: any): boolean {
  return (
    STUCK_STATUS.has(lower(r.status)) ||
    STUCK_TRACKED_STATUS.has(lower(r.trackedDownloadStatus)) ||
    STUCK_STATES.has(lower(r.trackedDownloadState))
  );
}

/**
 * Everything in Lidarr's download queue, in one request.
 * GET /queue/details (Lidarr.Api.V1/Queue/QueueDetailsController.cs) returns the whole queue unpaged,
 * including releases held back by a delay profile (pending). GET /queue is paged (10 per page by
 * default), so it would need a large pageSize or several calls. QueueService.MapQueue makes one
 * record per album of a download, so a multi-album release shows up under each album's albumId.
 * includeAlbum defaults to true there; turned off to keep the response small.
 */
export async function fetchMusicQueue(): Promise<MusicQueue> {
  const records = await lidarr<any[]>('/queue/details?includeArtist=false&includeAlbum=false');
  const queue: MusicQueue = {
    downloading: { albumIds: new Set(), artistIds: new Set() },
    stuck: { albumIds: new Set(), artistIds: new Set() },
  };
  for (const r of records) {
    const bucket = isStuckQueueRecord(r) ? queue.stuck : queue.downloading;
    if (r.albumId != null) bucket.albumIds.add(r.albumId);
    if (r.artistId != null) bucket.artistIds.add(r.artistId);
  }
  return queue;
}

/**
 * Where a requested artist/album is in Lidarr. Precedence: files > healthy queue entry > stuck entry.
 * - album: `available` when every track has a file, `partial` when some do.
 * - artist: same, measured against statistics.trackCount (tracks of monitored, released albums,
 *   plus any with files; ArtistStats/ArtistStatisticsRepository.cs). totalTrackCount would include
 *   unreleased and unmonitored albums, so it's only a fallback.
 * - no files: `downloading` if it (for an artist: any of their albums) has a healthy queue entry,
 *   `stuck` if it only has failed/stalled/blocked ones, otherwise `searching`. (The route turns a
 *   long `searching` into `notFound`.)
 * `queue` is fetched once by the caller and shared between rows; pass null when the queue couldn't be
 * read (falls back to file counts only), or leave it out to fetch it here.
 */
export async function musicProgress(
  kind: 'artist' | 'album',
  foreignId: string,
  queue?: MusicQueue | null,
): Promise<MusicProgress> {
  const item =
    kind === 'artist'
      ? await existingArtist(foreignId)
      : (await lidarr<any[]>(`/album?foreignAlbumId=${foreignId}`)).find((a) => a.foreignAlbumId === foreignId);
  const stats = item?.statistics;
  const files = stats?.trackFileCount ?? 0;
  if (files > 0) {
    const needed = kind === 'artist' ? stats.trackCount ?? stats.totalTrackCount : stats.totalTrackCount;
    return needed != null && files < needed ? 'partial' : 'available';
  }
  if (!item?.id) return 'searching';
  if (queue === undefined) queue = await fetchMusicQueue().catch(() => null);
  if (!queue) return 'searching';
  const has = (ids: QueueIds) => (kind === 'artist' ? ids.artistIds : ids.albumIds).has(item.id);
  if (has(queue.downloading)) return 'downloading';
  if (has(queue.stuck)) return 'stuck';
  return 'searching';
}
