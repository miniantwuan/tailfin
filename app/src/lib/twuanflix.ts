// Client for the Twuanflix companion server (unified search + requests).
import { APP_NAME } from './brand';
import type { GenreFamilyInfo, Item } from './jellyfin';
import type { CategoryAssignments } from './categories';
import { currentSession } from './session';
import { adoptServerAddresses } from './address';
import type { SavedSpot } from './resumePlan';

export type VideoAvailability = 'none' | 'requested' | 'searching' | 'downloading' | 'stuck' | 'notFound' | 'partial' | 'available';

export interface LibraryHit {
  id: string;
  name: string;
  type: string;
  year?: number;
  artist?: string;
  imageTag?: string;
}

export interface VideoResult {
  tmdbId: number;
  mediaType: 'movie' | 'tv';
  title: string;
  year?: number;
  overview?: string;
  posterUrl?: string;
  availability: VideoAvailability;
  /** 0–1 while downloading or stuck. */
  progress?: number;
  /** Jellyfin item id, only when Seerr says it is available or partially available. */
  jellyfinId?: string;
}

export interface VideoDetails extends VideoResult {
  seasons?: { seasonNumber: number; name: string; episodeCount: number; availability: VideoAvailability; progress?: number }[];
}

export interface MusicResult {
  kind: 'artist' | 'album';
  foreignId: string;
  title: string;
  artistName: string;
  foreignArtistId: string;
  year?: number;
  albumType?: string;
  /** Live, Compilation, Remix… (Lidarr's albumType is only the primary type). */
  secondaryTypes?: string[];
  disambiguation?: string;
  imageUrl?: string;
  inLidarr: boolean;
}

export interface SearchResponse {
  library: LibraryHit[];
  video: VideoResult[];
  music: MusicResult[];
  errors: Record<string, string>;
}

export interface MusicRequest {
  id: number;
  kind: 'artist' | 'album';
  foreignId: string;
  title: string;
  artistName: string;
  imageUrl?: string;
  requestedBy: string;
  status: 'pending' | 'searching' | 'downloading' | 'stuck' | 'notFound' | 'partial' | 'available' | 'declined' | 'failed';
  error?: string;
  createdAt: string;
}

export interface VideoRequest {
  id: number;
  mediaType: 'movie' | 'tv';
  tmdbId: number;
  title: string;
  year?: number;
  posterUrl?: string;
  status: string;
  availability: VideoAvailability;
  /** 0–1 while downloading or stuck. */
  progress?: number;
  /** Jellyfin item id, only when Seerr says it is available or partially available. */
  jellyfinId?: string;
  createdAt: string;
}

export interface Me {
  id: string;
  name: string;
  isAdmin: boolean;
  /** remux: the server can repackage videos this phone can't play as they are (RemuxJob). */
  /** feedback: Settings › Send feedback is turned on (the server has the GitHub settings). */
  /** problemReports: "Report a problem" on a song, episode or movie is there (newer servers). */
  features: { videoRequests: boolean; musicRequests: boolean; invites?: boolean; remux?: boolean; feedback?: boolean; problemReports?: boolean };
  /** Where to stream movies and TV from, when the owner set a separate address on the server. */
  videoUrl?: string;
  /**
   * The Jellyfin address TVs on the home network reach (JELLYFIN_CAST_URL, else the server's JELLYFIN_URL).
   * Everything handed to a Cast device (stream, subtitles, artwork) is built on it. May be http.
   */
  castUrl?: string;
  /** How converted video goes to a Cast device, when the owner set CAST_VIDEO (lib/jellyfin.ts castVideoMode). */
  castVideo?: string;
  /** The Jellyfin and Twuanflix addresses to use from now on (one shared address), when the owner set them. */
  jellyfinUrl?: string;
  twuanflixUrl?: string;
  /** Whether this person has seen Your music taste (the first DJ tap opens it instead of playing). */
  tasteSeen?: boolean;
}

// ---------- Your music taste (server/src/routes/taste.ts) ----------

/** Less = about half as often as Normal (DJ, mixes, Discover, radio, Shuffle all); mixes never start from it. */
export type TasteChoice = 'more' | 'normal' | 'less' | 'dislike';
export type DjMode = 'familiar' | 'mixed' | 'discover';
export type DjMood = 'any' | 'chill' | 'upbeat';

export interface TasteGenre {
  key: string;
  name: string;
  plays: number;
  /** 0–1 of the person's plays. */
  share: number;
  choice: TasteChoice;
}
export interface TasteOtherGenre {
  key: string;
  name: string;
  artistCount: number;
  choice: TasteChoice;
}
export interface TasteArtist {
  id: string;
  name: string;
  nameKey: string;
  imageTag?: string;
  imageId?: string;
  mbid?: string;
  family: { key: string; name: string } | null;
  choice: TasteChoice;
}
export interface LeftOut {
  kind: 'family' | 'artist' | 'song';
  key: string;
  name: string;
  /** Songs: the song's main artist. */
  artistName?: string;
  id?: string;
  changedAt: string;
}
/**
 * GET /api/taste. `genres` and `otherGenres` never include the "Other" family (it isn't choosable);
 * shares are of all plays, Other's included. `artists`: the top 25, real library artists only.
 */
export interface TastePage {
  summary: { plays: number; favorites: number; mainFamilies: string[]; hasPlays: boolean };
  genres: TasteGenre[];
  otherGenres: TasteOtherGenre[];
  artists: TasteArtist[];
  leftOut: LeftOut[];
  seen: boolean;
}
/**
 * GET /api/taste/artists?q=: every library artist (real artists only; combined credits like
 * "2Pac / Above The Law" count as the artists inside them), in sections by genre family: the taste
 * page's genre order (Your genres, then Others in your library), each A–Z, and artists with no family
 * last under key 'other' (the app names it, e.g. "More artists"; `name` carries that as a default).
 * Each artist once. `q` filters across all sections; empty sections are left out. Not paged.
 */
export interface TasteArtistSection {
  key: string;
  name: string;
  artists: TasteArtist[];
}
export interface TasteArtists {
  total: number;
  sections: TasteArtistSection[];
}
export type TasteChange =
  | { kind: 'family'; key: string; value: TasteChoice }
  | { kind: 'artist'; id?: string; name?: string; value: TasteChoice }
  | { kind: 'song'; id: string; value: TasteChoice };
/** One list of the filter: main artists (id or name, combined credits included), songs, families. */
export interface TasteFilterList {
  artistIds: string[];
  artistNames: string[];
  songIds: string[];
  families: string[];
}
/**
 * What Shuffle all and the app's own radio leave out (the top-level lists: Dislike), and under `less`
 * what they keep only with the chance `lessKeep` (about 0.5: half as often). A song is Less when it
 * or its main artist is in `less` (an artist's own Dislike / More wins: they're in the other list or neither).
 */
export interface TasteFilter extends TasteFilterList {
  less?: TasteFilterList;
  lessKeep?: number;
}
export interface DjSettings {
  mode: DjMode;
  mood: DjMood;
}
export interface DjSet {
  tracks: Item[];
  segments: { start: number; artist: string; reason: string }[];
  lastArtistId?: string;
  similarity: boolean;
  tasteSeen?: boolean;
  settings?: DjSettings;
  /** Everything is left out by Your music taste: show `message`. */
  nothingLeft?: boolean;
  message?: string;
  /** Too few songs fit the mood; `note` says so (also in trackReasons for those songs). */
  moodWidened?: boolean;
  note?: string;
  /** Per-song reason lines that override the segment's. */
  trackReasons?: Record<string, string>;
}

/**
 * A video the Twuanflix server repackages for this phone (POST/GET /api/downloads/remux, server/src/remux.ts).
 * 'preparing' while it waits or runs (about a minute for a film); 'ready' with the file's exact size and
 * address; 'failed' with why: 'unsupported' = it can't be repackaged for this phone, 'busy' = the server
 * is out of disk space or this person has too many waiting (try later), 'failed' = it went wrong (try
 * again: preparing a failed job again starts afresh). Unknown or expired jobs answer 404 (TwuanflixError
 * status 404): prepare again. The server also forgets jobs when it restarts.
 */
export interface RemuxJob {
  jobId: string;
  state: 'preparing' | 'ready' | 'failed';
  /** Exact, once ready. */
  sizeBytes?: number;
  /** Once ready: the file, without the sign-in. Download it with remuxFileUrl(url). */
  url?: string;
  error?: 'unsupported' | 'busy' | 'failed';
}

/** The ready file's address with this person's Jellyfin token added (plain GET, Range supported, no headers). */
export function remuxFileUrl(url: string): string {
  const { token } = currentSession();
  return `${url}${url.includes('?') ? '&' : '?'}${new URLSearchParams({ ApiKey: token })}`;
}

let meCache: { token: string; me: Me; at: number } | undefined;
/**
 * /api/me, cached 10 minutes per sign-in. Undefined without a Twuanflix server; when it can't be reached,
 * the last answer for this sign-in (else undefined).
 */
async function cachedMe(): Promise<Me | undefined> {
  if (!twuanflixConfigured()) return undefined;
  const { token } = currentSession();
  if (meCache?.token === token && Date.now() - meCache.at < 10 * 60_000) return meCache.me;
  try {
    const me = await fetchMe();
    meCache = { token, me, at: Date.now() };
    return me;
  } catch {
    return meCache?.token === token ? meCache.me : undefined;
  }
}

/** /api/me, then moves this sign-in to the addresses it offers, once they answer (in the background). */
async function fetchMe(): Promise<Me> {
  const me = await call<Me>('/api/me');
  if (me.jellyfinUrl || me.twuanflixUrl) void adoptServerAddresses(me);
  return me;
}

/**
 * At app start: asks the Twuanflix server (if any) which addresses to use, so people signed in at older
 * addresses move to new ones without signing in again. Never throws.
 */
export async function checkServerAddresses(): Promise<void> {
  await cachedMe().catch(() => undefined);
}

/**
 * Whether the Twuanflix server can repackage videos (features.remux from /api/me), cached 10 minutes per
 * sign-in. False without a Twuanflix server; when it can't be reached, the last answer (else false).
 */
export async function remuxAvailable(): Promise<boolean> {
  return (await cachedMe())?.features?.remux === true;
}

/**
 * The Jellyfin address Cast devices use (castUrl from /api/me), cached like remuxAvailable. Undefined
 * without a Twuanflix server, or when the server has none (an older server, or JELLYFIN_URL is localhost).
 */
export async function castUrl(): Promise<string | undefined> {
  return (await cachedMe())?.castUrl || undefined;
}

/** The server's CAST_VIDEO setting (/api/me), cached like castUrl. Undefined when it has none. */
export async function castVideo(): Promise<string | undefined> {
  return (await cachedMe())?.castVideo || undefined;
}

/** status: the server's HTTP status, or undefined when the server couldn't be reached. */
export class TwuanflixError extends Error {
  constructor(
    message: string,
    public status?: number,
  ) {
    super(message);
  }
}

/** What goes in the text message when an admin shares an invite. */
export const inviteShareText = (url: string) =>
  `Here's your invite to ${APP_NAME}, our app for music, movies and shows. Make your account here (the link works once, for 7 days): ${url}`;

export function twuanflixConfigured(): boolean {
  try {
    return Boolean(currentSession().twuanflixUrl);
  } catch {
    return false;
  }
}

async function call<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const { twuanflixUrl, token } = currentSession();
  if (!twuanflixUrl) throw new TwuanflixError(`Add your ${APP_NAME} server in Settings to search and request.`);
  let res: Response;
  try {
    res = await fetch(`${twuanflixUrl}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
  } catch {
    throw new TwuanflixError(`Couldn't reach the ${APP_NAME} server.`);
  }
  const text = await res.text();
  const data = text ? JSON.parse(text) : undefined;
  if (!res.ok) throw new TwuanflixError(data?.error ?? `Something went wrong on the ${APP_NAME} server. Try again in a moment.`, res.status);
  return data as T;
}

export async function checkTwuanflixServer(url: string): Promise<boolean> {
  try {
    const res = await fetch(`${url}/api/health`);
    return res.ok;
  } catch {
    return false;
  }
}

/** POST /api/feedback (server/src/routes/feedback.ts). The sender is whoever is signed in. */
export interface FeedbackReport {
  kind: 'bug' | 'idea';
  /** 10–4000 characters. */
  text: string;
  playing?: { type: 'song' | 'video'; title: string; artist?: string; album?: string; source?: string; episode?: string; on?: string };
  screen?: string;
  device: { model?: string; os?: string; osVersion?: string; appVersion?: string; build?: string };
  /** Base64 JPEG or PNG, at most 5 MB (resize first). */
  screenshot?: { data: string; type: 'image/jpeg' | 'image/png' };
}

/** What a problem report is about (POST /api/problems, server/src/routes/problems.ts). */
export interface ProblemItem {
  type: 'song' | 'episode' | 'movie';
  /** Its Jellyfin id. */
  id: string;
  title: string;
  /** Song: the artist. Episode: the show. */
  by?: string;
  /** Song: the album. Episode: "S2 · E3". Movie: the year. */
  detail?: string;
  /** Song: the album's id. Episode: the show's. */
  parentId?: string;
}
export interface ProblemReport {
  item: ProblemItem;
  problem: string;
  /** Up to 1000 characters; needed for "other". */
  note?: string;
  /** Ask for a new copy. Only a suggestion for whoever runs the server. */
  redownload: boolean;
  /** Seconds in, when it was playing. */
  position?: number;
  device?: FeedbackReport['device'];
}

/** A daily mix or Discover, built by the Twuanflix server from your own listening (songs are Jellyfin items). */
export interface Mix {
  id: string;
  title: string;
  subtitle: string;
  tracks: Item[];
}

export interface Invite {
  code: string;
  url: string;
  note?: string;
  createdAt: string;
  linkExpiresAt: string;
  libraryIds: string[];
  accountDays?: number;
  musicWeeklyLimit?: number;
  movieLimit?: number;
  movieDays?: number;
  tvLimit?: number;
  tvDays?: number;
  status: 'unused' | 'used' | 'expired' | 'revoked';
  usedByName?: string;
  /** Set when a sign-up failed half-way and something needs cleaning up. */
  problem?: string;
}

export interface InvitedAccount {
  userId: string;
  name: string;
  createdAt: string;
  expiresAt?: string;
  disabled: boolean;
  musicWeeklyLimit?: number;
  /** false = not linked to Jellyseerr yet (retried automatically); undefined when there's no Jellyseerr. */
  seerrLinked?: boolean;
}

export interface NewInvite {
  note?: string;
  libraryIds: string[];
  accountDays?: number;
  musicWeeklyLimit?: number;
  movieLimit?: number;
  movieDays?: number;
  tvLimit?: number;
  tvDays?: number;
}

/** "x of y left" for each kind of request; limit undefined = no limit. */
export interface Limit {
  limit?: number;
  used: number;
  remaining?: number;
  days?: number;
}

/** The saved listening spot (server/src/routes/listening.ts). `queue` and `order` are left out of a brief read. */
export interface ListeningState extends Omit<SavedSpot, 'queue' | 'order'> {
  deviceId: string;
  deviceName: string;
  savedAt: number;
  length: number;
  queue?: SavedSpot['queue'];
  order?: number[];
}
interface ListeningDevice {
  deviceId: string;
  deviceName: string;
}

export const twuanflix = {
  me: fetchMe,
  // Resume listening (resume.ts). 404 from a server older than this feature.
  listening: (brief = false) => call<{ state: ListeningState | null }>(`/api/listening${brief ? '?brief=1' : ''}`),
  saveListening: (spot: SavedSpot & ListeningDevice) => call<{ savedAt: number }>('/api/listening', { method: 'PUT', body: spot }),
  /** 409 when the server's saved queue is a different one: send the whole spot instead. */
  saveListeningMoment: (m: ListeningDevice & { queueId: string; index: number; position: number }) =>
    call<{ savedAt: number }>('/api/listening/position', { method: 'PUT', body: m }),
  /** Send feedback: becomes a GitHub issue and a board card. 429 = too many in a short time. */
  /** Report a problem with one song, episode or movie. 429 = too many in a short time. */
  reportProblem: (report: ProblemReport) => call<{ sent: true; id: number; updated?: boolean }>('/api/problems', { method: 'POST', body: report }),
  sendFeedback: (report: FeedbackReport) => call<{ sent: true; issue: number; board: boolean }>('/api/feedback', { method: 'POST', body: report }),
  /** Today's daily mixes and Discover. They stay the same all day. */
  mixes: () => call<{ mixes: Mix[]; day: string; similarity: boolean }>('/api/mixes'),
  /** A DJ set: a few songs each from a chain of related artists. `after` carries on from an artist. */
  dj: (after?: string) =>
    call<DjSet>(
      `/api/dj${after ? `?after=${encodeURIComponent(after)}` : ''}`,
    ),
  /** Songs Last.fm says are similar to a seed song, album or artist (empty without Last.fm). */
  /** A shuffle where each song sounds like the one before; `order` is null when too few are analysed. */
  // Your music taste and the DJ card (DESIGN.md "Your music taste and the DJ").
  taste: () => call<TastePage>('/api/taste'),
  tasteArtists: (q: string) => call<TasteArtists>(`/api/taste/artists?q=${encodeURIComponent(q)}`),
  setTaste: (change: TasteChange) =>
    call<{ choice: { kind: string; key: string; name?: string; id?: string } | null; value: TasteChoice; mixesChanged: boolean }>('/api/taste', { method: 'PUT', body: change }),
  startOver: () => call<{ cleared: boolean; mixesChanged: boolean }>('/api/taste', { method: 'DELETE' }),
  tasteSeen: () => call<{ seen: boolean }>('/api/taste/seen', { method: 'POST' }),
  tasteFilter: () => call<TasteFilter>('/api/taste/filter'),
  djSettings: () => call<DjSettings>('/api/dj/settings'),
  setDjSettings: (s: Partial<DjSettings>) => call<DjSettings>('/api/dj/settings', { method: 'PUT', body: s }),
  soundOrder: (tracks: { id: string; title: string; album?: string; albumArtist?: string; artist: string }[], heard: string[], first?: string) =>
    call<{ order: string[] | null; analysed: number }>('/api/sound/order', { method: 'POST', body: { tracks, heard, first } }),
  radioSimilar: (seedId: string) => call<{ similar: Item[]; similarity: boolean }>(`/api/radio/similar?seed=${encodeURIComponent(seedId)}`),
  search: (q: string) => call<SearchResponse>(`/api/search?q=${encodeURIComponent(q)}`),
  videoDetails: (mediaType: 'movie' | 'tv', tmdbId: number) => call<VideoDetails>(`/api/video/${mediaType}/${tmdbId}`),
  requestVideo: (body: { mediaType: 'movie' | 'tv'; tmdbId: number; seasons?: number[] | 'all' }) =>
    call<{ request: { id: number; status: string } }>('/api/requests/video', { method: 'POST', body }),
  myVideoRequests: () => call<{ requests: VideoRequest[] }>('/api/requests/video'),
  requestMusic: (r: MusicResult) =>
    call<{ request: MusicRequest; duplicate?: boolean }>('/api/requests/music', {
      method: 'POST',
      body: { kind: r.kind, foreignId: r.foreignId, title: r.title, artistName: r.artistName, imageUrl: r.imageUrl },
    }),
  /** Which Watch categories each movie and show is in, decided on the server. */
  videoCategories: () => call<CategoryAssignments>('/api/video/categories'),
  /** Library › Genres worked out on the server (genre rules can change without an app build). */
  genreFamilies: () => call<{ families: GenreFamilyInfo[] }>('/api/music/genre-families'),
  /** Shows this person removed from Next up, with the episode showing when they did. */
  nextUpHidden: () => call<{ hidden: { seriesId: string; episodeId: string; hiddenAt: string }[] }>('/api/next-up/hidden'),
  hideFromNextUp: (seriesId: string, episodeId: string) => call<{ ok: true }>('/api/next-up/hidden', { method: 'POST', body: { seriesId, episodeId } }),
  /** A requestable artist and their albums (from Lidarr), newest first. */
  musicArtist: (foreignArtistId: string) =>
    call<{ artist: MusicResult & { overview?: string }; albums: MusicResult[]; incomplete?: boolean }>(`/api/music/artist/${foreignArtistId}`),
  musicRequests: (scope: 'mine' | 'all' = 'mine') =>
    call<{ requests: MusicRequest[] }>(`/api/requests/music${scope === 'all' ? '?scope=all' : ''}`),
  approveMusic: (id: number) => call<{ request: MusicRequest }>(`/api/requests/music/${id}/approve`, { method: 'POST' }),
  declineMusic: (id: number) => call<{ request: MusicRequest }>(`/api/requests/music/${id}/decline`, { method: 'POST' }),
  cancelMusic: (id: number) => call<void>(`/api/requests/music/${id}`, { method: 'DELETE' }),
  // Invites (admins only).
  libraries: () => call<{ libraries: { id: string; name: string; collectionType?: string }[] }>('/api/admin/libraries'),
  invites: () => call<{ invites: Invite[] }>('/api/invites'),
  createInvite: (body: NewInvite) => call<{ invite: Invite; url: string }>('/api/invites', { method: 'POST', body }),
  /** Clears an invite's "Needs attention" note once the admin has cleaned up. */
  resolveInvite: (code: string) => call<void>(`/api/invites/${encodeURIComponent(code)}/resolve`, { method: 'POST' }),
  revokeInvite: (code: string) => call<void>(`/api/invites/${encodeURIComponent(code)}`, { method: 'DELETE' }),
  accounts: () => call<{ accounts: InvitedAccount[] }>('/api/accounts'),
  extendAccount: (userId: string, days: number | null) =>
    call<{ account: InvitedAccount }>(`/api/accounts/${encodeURIComponent(userId)}/extend`, { method: 'POST', body: { days } }),
  // Repackaged video downloads (see RemuxJob). Same answer for the same person and version until released.
  remuxPrepare: (itemId: string, mediaSourceId: string) => call<RemuxJob>('/api/downloads/remux', { method: 'POST', body: { itemId, mediaSourceId } }),
  remuxStatus: (jobId: string) => call<RemuxJob>(`/api/downloads/remux/${encodeURIComponent(jobId)}`),
  /** The phone has the file (or gave up): the server deletes it. 404 if it's already gone. */
  remuxRelease: (jobId: string) => call<void>(`/api/downloads/remux/${encodeURIComponent(jobId)}`, { method: 'DELETE' }),
  /** Your own request limits ("x of y left"). */
  myLimits: () => call<{ music: Limit; movie?: Limit; tv?: Limit }>('/api/me/limits'),
};
