// Thin Jellyfin API client: just the calls Twuanflix needs.
import { APP_NAME, CAST_APP_ID } from './brand';
import Constants from 'expo-constants';
import { Platform } from 'react-native';
import { currentSession, useSession } from './session';
import { artistFamily, familyOf, mainFamily, type GenreFamily } from './genres';
import { useSettings } from './settings';
import { getTrackPref } from './trackPrefs';
import { castUrl, castVideo, remuxAvailable } from './twuanflix';

export const CLIENT_NAME = APP_NAME;
/** The app's version, from app/package.json through the app config. One number with the server's. */
export const CLIENT_VERSION = Constants.expoConfig?.version ?? '0.0.0';
/** The commit this build was made from (short), when the build knew it. */
export const BUILD_COMMIT = (Constants.expoConfig?.extra?.commit as string | undefined) || undefined;

export interface Item {
  /** External ids, e.g. { MusicBrainzArtist: '…' }. Only on single-item fetches. */
  ProviderIds?: Record<string, string>;
  Id: string;
  Name: string;
  Type: 'Audio' | 'MusicAlbum' | 'MusicArtist' | 'Playlist' | 'Movie' | 'Series' | string;
  Album?: string;
  AlbumId?: string;
  AlbumArtist?: string;
  AlbumArtists?: { Id: string; Name: string }[];
  ArtistItems?: { Id: string; Name: string }[];
  Artists?: string[];
  AlbumPrimaryImageTag?: string;
  ImageTags?: { Primary?: string };
  RunTimeTicks?: number;
  ProductionYear?: number;
  IndexNumber?: number;
  ParentIndexNumber?: number;
  ChildCount?: number;
  SongCount?: number;
  Overview?: string;
  Genres?: string[];
  /** Same genres with their ids; returned when Fields includes Genres. */
  GenreItems?: { Id: string; Name: string }[];
  UserData?: { IsFavorite?: boolean; PlayCount?: number; LastPlayedDate?: string };
  /**
   * Songs only: Jellyfin has a lyrics file for it (an .lrc/.elrc/.txt next to the song, or lyrics it
   * pulled out of the tags on scan). Set on every Audio item in every list, no Fields needed (10.9+).
   * Can be true while music.lyrics() still answers null (a lyrics file Jellyfin can't parse).
   */
  HasLyrics?: boolean;
}

/** Lyrics ready for the UI. `start` is in seconds and only set when `synced`. */
export interface Lyrics {
  lines: { text: string; start?: number }[];
  synced: boolean;
}

/** Jellyfin's LyricDto (10.9+). Cues (word timing, 10.11+) are ignored. */
interface LyricDto {
  Metadata?: { IsSynced?: boolean };
  Lyrics?: { Text?: string; Start?: number }[];
}

// LRC header tags ([ar: …], [ti: …], [offset: …]) that show up as text when Jellyfin falls back to its
// plain-text parser for an .lrc file without timestamps.
const LRC_TAG = /^\[(ar|al|ti|au|by|offset|length|re|tool|ve|#)\s*:.*\]$/i;

function toLyrics(dto: LyricDto | undefined): Lyrics | null {
  const raw = dto?.Lyrics ?? [];
  if (!raw.some((l) => l.Text?.trim())) return null;
  // Jellyfin's own parsers never set Metadata.IsSynced, so go by the timestamps: the LRC parser gives
  // every line a Start (ticks), the plain-text parser none. All-zero Starts are not real timing.
  const synced =
    dto?.Metadata?.IsSynced !== false && raw.every((l) => typeof l.Start === 'number') && raw.some((l) => (l.Start ?? 0) > 0);
  if (synced) return { synced, lines: raw.map((l) => ({ text: (l.Text ?? '').trim(), start: (l.Start ?? 0) / TICKS_PER_SECOND })) };
  const lines = raw.map((l) => ({ text: (l.Text ?? '').trim() })).filter((l) => !LRC_TAG.test(l.text));
  // Plain text keeps blank lines between verses, but not at the start or end (a file's final newline).
  while (lines.length && !lines[0].text) lines.shift();
  while (lines.length && !lines[lines.length - 1].text) lines.pop();
  return { synced: false, lines };
}

export interface ItemsResult {
  Items: Item[];
  TotalRecordCount: number;
}

const ITEM_FIELDS = 'PrimaryImageAspectRatio,Genres,Overview,ChildCount,DateCreated';

export function authHeader(token?: string): string {
  const { deviceId } = useSession.getState();
  // "Android TV" on a TV build (react-native-tvos sets Platform.isTV), so sessions are told apart in
  // Jellyfin's dashboard; it is also the name a Quick Connect sign-in gives the TV's session. The
  // DeviceId is unchanged, so no duplicate device appears.
  const device = Platform.isTV ? 'Android TV' : Platform.OS === 'ios' ? 'iPhone' : Platform.OS === 'android' ? 'Android' : Platform.OS;
  return (
    `MediaBrowser Client="${CLIENT_NAME}", Device="${device}", DeviceId="${deviceId}", Version="${CLIENT_VERSION}"` +
    (token ? `, Token="${token}"` : '')
  );
}

export class JellyfinError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

async function call<T>(
  path: string,
  init: { method?: string; params?: Record<string, string | number | boolean | undefined>; body?: unknown; timeoutMs?: number } = {},
  base?: { url: string; token?: string },
): Promise<T> {
  const s = base ?? (() => {
    const cur = currentSession();
    return { url: cur.jellyfinUrl, token: cur.token };
  })();
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(init.params ?? {})) if (v !== undefined) qs.set(k, String(v));
  // A unique URL per read, so no cache keyed on the URL (OkHttp, NSURLCache, a Cloudflare cache rule)
  // can hand back an old answer, e.g. the favorites list from before a favorite. Jellyfin ignores
  // query parameters it doesn't know. Same "_" parameter fetch's own cache: 'no-store' would add.
  if ((init.method ?? 'GET') === 'GET') qs.set('_', String(Date.now()));
  const url = `${s.url}${path}${qs.size ? `?${qs}` : ''}`;
  // React Native's fetch has no time limit of its own on Android (OkHttp timeouts 0), so a request into a
  // network that swallows packets can hang for minutes; timeoutMs gives up (rejects) after that long.
  const abort = init.timeoutMs ? new AbortController() : undefined;
  const timer = abort ? setTimeout(() => abort.abort(), init.timeoutMs) : undefined;
  const res = await fetch(url, {
    signal: abort?.signal,
    method: init.method ?? 'GET',
    headers: {
      Authorization: authHeader(s.token),
      Accept: 'application/json',
      // Library data changes under us (favorites, play counts), so never answer a request from an
      // HTTP cache. React Native on Android puts every fetch through OkHttp with a 10 MB disk cache
      // (OkHttpClientProvider.createClientBuilder); "no-cache" makes OkHttp always go to the server
      // and "no-store" keeps it from saving the response. Jellyfin sends no caching headers on JSON,
      // but a proxy in front of it (Cloudflare, nginx) can add some. Images and streams don't go
      // through call(), so their caching is unchanged.
      'Cache-Control': 'no-cache, no-store',
      Pragma: 'no-cache',
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  }).finally(() => clearTimeout(timer));
  if (res.status === 401 && !base) {
    // Token revoked or expired: send the user back to sign in.
    useSession.getState().signOut();
  }
  if (!res.ok) throw new JellyfinError(res.status, (await res.text()) || res.statusText);
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

export const normalizeUrl = (url: string) => {
  let u = url.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(u)) u = `http://${u}`;
  return u;
};

// ---------- Auth ----------

/** Jellyfin's AuthenticationResult (the fields read): the same from a password and a Quick Connect sign-in, 10.9-12.2. */
interface AuthenticationResult {
  AccessToken: string;
  User: { Id: string; Name: string; Policy?: UserPolicy; Configuration?: UserConfiguration };
}

export async function login(serverUrl: string, username: string, password: string) {
  const url = normalizeUrl(serverUrl);
  const res = await call<AuthenticationResult>('/Users/AuthenticateByName', { method: 'POST', body: { Username: username, Pw: password } }, { url });
  return signedIn(url, res);
}

/** A sign-in's answer as the session's fields. */
function signedIn(url: string, res: AuthenticationResult) {
  // The login answer carries the policy and settings too, so canDownload() and video.autoplayNext() need no extra request this run.
  if (typeof res.User.Policy?.EnableContentDownloading === 'boolean')
    downloadPolicy = { token: res.AccessToken, allowed: res.User.Policy.EnableContentDownloading };
  if (typeof res.User.Configuration?.EnableNextEpisodeAutoPlay === 'boolean')
    autoplaySetting = { token: res.AccessToken, value: res.User.Configuration.EnableNextEpisodeAutoPlay };
  return {
    jellyfinUrl: url,
    token: res.AccessToken,
    userId: res.User.Id,
    userName: res.User.Name,
    isAdmin: Boolean(res.User.Policy?.IsAdministrator),
  };
}

// ---------- Quick Connect (signing in on a TV) ----------
// Checked in Jellyfin's source at v10.9.11, v10.10.7, v10.11.0 and v12.2 (ca0f16e): QuickConnectController,
// UserController.AuthenticateWithQuickConnect, QuickConnectManager, ExceptionMiddleware. Same on all of them,
// except that 12.2 dropped the old GET /QuickConnect/Initiate (POST only, which every version has).
// The TV: quickConnect.initiate → show `code` → quickConnect.waitForSignIn (polls quickConnect.check, then
// quickConnect.signIn). The phone: quickConnect.authorize(code) as the signed-in person.
// - Initiate needs Client, Device, DeviceId and Version in the header (TryConnect; authHeader sends all
//   four). The TV's token is issued for that DeviceId and Device name (AuthenticateDirect), so the TV's
//   DeviceId must be the one it keeps using afterwards.
// - A request expires 10 minutes after it was made (Timeout = 10); after approval the code stays readable
//   for about another 11 minutes, and the secret can be exchanged more than once until then.
// - Errors (ExceptionMiddleware): Quick Connect turned off → 401; unknown or expired secret or code → 404;
//   approving an already approved code → 500 (InvalidOperationException).

/** A Quick Connect request as Jellyfin returns it (QuickConnectResult). */
interface QuickConnectResultDto {
  Authenticated: boolean;
  Secret: string;
  /** 6 digits. */
  Code: string;
  DeviceId: string;
  DeviceName: string;
  AppName: string;
  AppVersion: string;
  DateAdded: string;
}

export interface QuickConnectRequest {
  /** Kept on the TV only; exchanged for the token once approved. */
  secret: string;
  /** The 6-digit code the TV shows and the person approves. */
  code: string;
  /** The person approved it (in Jellyfin or on their phone). */
  authenticated: boolean;
  /** Who asked, as Jellyfin shows it ("Android TV", "Twuanflix"). */
  deviceName: string;
  appName: string;
}

/** Why Quick Connect didn't work: `disabled` (turned off on the server), `expired` (unknown or timed-out code/secret), `already-approved`, `failed` (anything else). */
export class QuickConnectError extends Error {
  constructor(public reason: 'disabled' | 'expired' | 'already-approved' | 'failed', public status?: number) {
    super(`Quick Connect ${reason}`);
  }
}

const toQuickConnect = (r: QuickConnectResultDto): QuickConnectRequest => ({
  secret: r.Secret,
  code: r.Code,
  authenticated: !!r.Authenticated,
  deviceName: r.DeviceName,
  appName: r.AppName,
});

function quickConnectError(e: unknown, onServerError: QuickConnectError['reason'] = 'failed'): QuickConnectError {
  if (e instanceof QuickConnectError) return e;
  const status = e instanceof JellyfinError ? e.status : undefined;
  const reason = status === 401 ? 'disabled' : status === 404 ? 'expired' : status === 500 ? onServerError : 'failed';
  return new QuickConnectError(reason, status);
}

/** How often the TV asks whether its code was approved. */
const QUICK_CONNECT_POLL_MS = 5000;

export const quickConnect = {
  /** GET /QuickConnect/Enabled (no auth): whether the server allows it (on by default, ServerConfiguration.QuickConnectAvailable). */
  enabled: (serverUrl: string) => call<boolean>('/QuickConnect/Enabled', {}, { url: normalizeUrl(serverUrl) }).then((v) => v === true),

  /** TV: POST /QuickConnect/Initiate (no token). Starts a request; show `code`, keep `secret`. */
  initiate: (serverUrl: string): Promise<QuickConnectRequest> =>
    call<QuickConnectResultDto>('/QuickConnect/Initiate', { method: 'POST' }, { url: normalizeUrl(serverUrl) }).then(toQuickConnect, (e) => {
      throw quickConnectError(e);
    }),

  /** TV: GET /QuickConnect/Connect?secret=… Whether the code has been approved yet. */
  check: (serverUrl: string, secret: string): Promise<QuickConnectRequest> =>
    call<QuickConnectResultDto>('/QuickConnect/Connect', { params: { secret } }, { url: normalizeUrl(serverUrl) }).then(toQuickConnect, (e) => {
      throw quickConnectError(e);
    }),

  /** TV: POST /Users/AuthenticateWithQuickConnect { Secret } once approved. Same result as login(). */
  signIn: async (serverUrl: string, secret: string) => {
    const url = normalizeUrl(serverUrl);
    try {
      const res = await call<AuthenticationResult>('/Users/AuthenticateWithQuickConnect', { method: 'POST', body: { Secret: secret } }, { url });
      return signedIn(url, res);
    } catch (e) {
      throw quickConnectError(e);
    }
  },

  /**
   * TV: polls until the code is approved, then signs in. Rejects with QuickConnectError ('expired' after the
   * 10 minutes, 'disabled' if it's turned off meanwhile), or when `signal` aborts (the screen closed).
   * A failed poll (network blip) is retried at the next interval.
   */
  waitForSignIn: (serverUrl: string, request: Pick<QuickConnectRequest, 'secret'>, opts: { signal?: AbortSignal; intervalMs?: number } = {}) =>
    new Promise<ReturnType<typeof signedIn>>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stop = () => {
        clearTimeout(timer);
        reject(new QuickConnectError('failed'));
      };
      if (opts.signal?.aborted) return stop();
      opts.signal?.addEventListener('abort', stop, { once: true });
      const done = (f: () => void) => {
        opts.signal?.removeEventListener('abort', stop);
        f();
      };
      const tick = async () => {
        if (opts.signal?.aborted) return;
        try {
          const r = await quickConnect.check(serverUrl, request.secret);
          if (opts.signal?.aborted) return;
          if (r.authenticated) {
            const session = await quickConnect.signIn(serverUrl, request.secret);
            return done(() => resolve(session));
          }
        } catch (e) {
          if (e instanceof QuickConnectError && (e.reason === 'expired' || e.reason === 'disabled')) return done(() => reject(e));
        }
        if (!opts.signal?.aborted) timer = setTimeout(tick, opts.intervalMs ?? QUICK_CONNECT_POLL_MS);
      };
      timer = setTimeout(tick, opts.intervalMs ?? QUICK_CONNECT_POLL_MS);
    }),

  /**
   * Phone ("Sign in on a TV"): POST /QuickConnect/Authorize?code=… as the signed-in person, so the TV signs
   * in as them. No userId is sent (it defaults to the token's user; another user's id needs an admin).
   * Errors never sign the phone out (the 401 here means "Quick Connect is off", not a bad token).
   */
  authorize: async (code: string): Promise<true> => {
    const { jellyfinUrl, token } = currentSession();
    try {
      const ok = await call<boolean>('/QuickConnect/Authorize', { method: 'POST', params: { code: code.replace(/\D/g, '') } }, { url: jellyfinUrl, token });
      if (ok !== true) throw new QuickConnectError('failed');
      return true;
    } catch (e) {
      throw quickConnectError(e, 'already-approved');
    }
  },
};

/** The parts of Jellyfin's UserPolicy the app reads (same fields 10.9 through 12.2). */
interface UserPolicy {
  IsAdministrator?: boolean;
  /** Dashboard > Users > "Allow media downloading". New users get true (UserPolicy constructor). */
  EnableContentDownloading?: boolean;
}

/** The parts of Jellyfin's UserConfiguration the app reads (same field 10.9 through 12.2). */
interface UserConfiguration {
  /** "Play next episode automatically" (the user's playback setting). New users get true. */
  EnableNextEpisodeAutoPlay?: boolean;
}

let downloadPolicy: { token: string; allowed: boolean } | null = null;
let autoplaySetting: { token: string; value: boolean } | null = null;
let meRequest: { token: string; promise: Promise<{ Policy?: UserPolicy; Configuration?: UserConfiguration; PrimaryImageTag?: string | null }> } | null = null;

/**
 * Whether a sign-in works at another address: GET /Users/Me (10.9+, [Authorize]) there with this token and the
 * usual MediaBrowser header (same DeviceId, so no new "device"). True only for a 200 naming this same user.
 * Never signs out (a 401 there says nothing about the current address) and never throws or logs.
 */
export async function signInWorksAt(url: string, auth: { token: string; userId: string }, timeoutMs = 5000): Promise<boolean> {
  try {
    const me = await call<{ Id?: string }>('/Users/Me', { timeoutMs }, { url: normalizeUrl(url), token: auth.token });
    return typeof me?.Id === 'string' && normId(me.Id) === normId(auth.userId);
  } catch {
    return false;
  }
}

/** GET /Users/Me (10.9+), one request per token for the app run (shared by canDownload and video.autoplayNext); a failed one is retried next time. */
function usersMe() {
  const { token } = currentSession();
  if (meRequest?.token !== token) {
    const promise = call<{ Policy?: UserPolicy; Configuration?: UserConfiguration; PrimaryImageTag?: string | null }>('/Users/Me');
    meRequest = { token, promise };
    promise.catch(() => {
      if (meRequest?.promise === promise) meRequest = null;
    });
  }
  return meRequest.promise;
}

/**
 * The signed-in person's own Jellyfin picture (the menu button and the menu's top row), or null when they
 * haven't set one. UserDto.PrimaryImageTag from GET /Users/Me; the image is GET /UserImage?userId=&tag=
 * (10.9+; the tag makes it cacheable and changes when the picture does).
 */
export async function myPicture(): Promise<string | null> {
  const me = await usersMe();
  const { jellyfinUrl, userId } = currentSession();
  return me.PrimaryImageTag ? `${jellyfinUrl}/UserImage?userId=${encodeURIComponent(userId)}&tag=${encodeURIComponent(me.PrimaryImageTag)}` : null;
}

/**
 * Whether this user may download songs to the phone: Jellyfin's "Allow media downloading" user setting
 * (Policy.EnableContentDownloading, from GET /Users/Me, 10.9+). Jellyfin refuses /Items/{id}/Download
 * with 403 when it is off. Remembered per token for the app run, so an admin's change shows after a
 * restart. When the server can't be reached, answers the last known value, or false if there is none.
 */
export async function canDownload(): Promise<boolean> {
  const { token } = currentSession();
  if (downloadPolicy?.token === token) return downloadPolicy.allowed;
  try {
    const me = await usersMe();
    downloadPolicy = { token, allowed: me.Policy?.EnableContentDownloading === true };
    return downloadPolicy.allowed;
  } catch {
    return false;
  }
}

export async function logout() {
  try {
    await call('/Sessions/Logout', { method: 'POST' });
  } catch {
    // Signing out locally is what matters.
  }
}

// ---------- Browsing ----------

type Params = Record<string, string | number | boolean | undefined>;

function items(params: Params) {
  const { userId } = currentSession();
  return call<ItemsResult>('/Items', {
    params: { userId, Recursive: true, Fields: ITEM_FIELDS, EnableUserData: true, ...params },
  });
}

export const music = {
  recentlyAdded: (limit = 20) =>
    items({ IncludeItemTypes: 'MusicAlbum', SortBy: 'DateCreated', SortOrder: 'Descending', Limit: limit }),

  /**
   * Songs this user played, newest first (10.9+). Jellyfin sets the song's UserData.LastPlayedDate and
   * Played (and adds 1 to PlayCount) when we report POST /Sessions/Playing, which the app sends only after
   * 30 s of listening, or at the end of a shorter song (playCount.ts). Songs skipped sooner never show here.
   */
  recentlyPlayed: (limit = 20) =>
    items({
      IncludeItemTypes: 'Audio',
      Filters: 'IsPlayed',
      SortBy: 'DatePlayed',
      SortOrder: 'Descending',
      Limit: limit,
      EnableTotalRecordCount: false,
    }),

  /** Same as recentlyPlayed (older name, used by Home). */
  recentlyPlayedTracks: (limit = 30) => music.recentlyPlayed(limit),

  mostPlayedTracks: (limit = 30) =>
    items({ IncludeItemTypes: 'Audio', SortBy: 'PlayCount', SortOrder: 'Descending', Filters: 'IsPlayed', Limit: limit }),

  randomAlbums: (limit = 20) => items({ IncludeItemTypes: 'MusicAlbum', SortBy: 'Random', Limit: limit }),

  favoriteTracks: (limit = 200) =>
    items({ IncludeItemTypes: 'Audio', Filters: 'IsFavorite', SortBy: 'AlbumArtist,Album,SortName', Limit: limit }),

  albums: (opts: { start?: number; limit?: number; sort?: AlbumSort; search?: string } = {}) =>
    items({
      IncludeItemTypes: 'MusicAlbum',
      StartIndex: opts.start ?? 0,
      Limit: opts.limit ?? 60,
      SearchTerm: opts.search,
      ...ALBUM_SORTS[opts.sort ?? 'name'],
    }),

  artists: (opts: { start?: number; limit?: number } = {}) => {
    const { userId } = currentSession();
    return call<ItemsResult>('/Artists/AlbumArtists', {
      params: {
        userId,
        Fields: ITEM_FIELDS,
        SortBy: 'SortName',
        StartIndex: opts.start ?? 0,
        Limit: opts.limit ?? 100,
        EnableUserData: true,
      },
    });
  },

  playlists: () => items({ IncludeItemTypes: 'Playlist', MediaTypes: 'Audio', SortBy: 'SortName' }),

  favoriteAlbums: (limit = 60) =>
    items({ IncludeItemTypes: 'MusicAlbum', Filters: 'IsFavorite', SortBy: 'SortName', Limit: limit }),

  favoriteArtists: (limit = 30) => {
    const { userId } = currentSession();
    return call<ItemsResult>('/Artists', {
      params: { userId, isFavorite: true, SortBy: 'SortName', Fields: ITEM_FIELDS, EnableUserData: true, Limit: limit },
    });
  },

  /** These songs as the library has them now, in the order asked; ones that are gone are left out. */
  songsByIds: (ids: string[]) => itemsByIds<Item>(ids, { Fields: ITEM_FIELDS, EnableUserData: true }),

  item: (id: string) => {
    const { userId } = currentSession();
    // ProviderIds only here (single item), e.g. the MusicBrainz id used to link to requests.
    return call<Item>(`/Items/${id}`, { params: { userId, Fields: `${ITEM_FIELDS},ProviderIds` } });
  },

  /** A few of the artist's albums with their external ids (to find a MusicBrainz artist id). */
  artistAlbumIds: (artistId: string) => {
    const { userId } = currentSession();
    return call<ItemsResult>('/Items', {
      params: { userId, AlbumArtistIds: artistId, IncludeItemTypes: 'MusicAlbum', Recursive: true, Fields: 'ProviderIds', Limit: 5 },
    });
  },

  albumTracks: (albumId: string) =>
    items({ ParentId: albumId, IncludeItemTypes: 'Audio', SortBy: 'ParentIndexNumber,IndexNumber,SortName' }),

  artistAlbums: (artistId: string) =>
    items({
      AlbumArtistIds: artistId,
      IncludeItemTypes: 'MusicAlbum',
      SortBy: 'ProductionYear,PremiereDate,SortName',
      SortOrder: 'Descending',
    }),

  /** Albums the artist appears on but isn't the album artist of (features, compilations). */
  artistAppearsOn: (artistId: string) =>
    items({ ContributingArtistIds: artistId, ExcludeItemIds: undefined, IncludeItemTypes: 'MusicAlbum', SortBy: 'ProductionYear', SortOrder: 'Descending' }),

  artistTopTracks: (artistId: string, limit = 10) =>
    items({ ArtistIds: artistId, IncludeItemTypes: 'Audio', SortBy: 'PlayCount,SortName', SortOrder: 'Descending', Limit: limit }),

  artistAllTracks: (artistId: string) =>
    items({ ArtistIds: artistId, IncludeItemTypes: 'Audio', SortBy: 'Album,ParentIndexNumber,IndexNumber' }),

  playlistTracks: (playlistId: string) => {
    const { userId } = currentSession();
    return call<ItemsResult>(`/Playlists/${playlistId}/Items`, { params: { userId, Fields: ITEM_FIELDS, EnableUserData: true } });
  },

  /** Jellyfin's built-in "radio": similar tracks seeded from a song, album, artist or genre. */
  instantMix: (id: string, limit = 80) => {
    const { userId } = currentSession();
    return call<ItemsResult>(`/Items/${id}/InstantMix`, { params: { userId, Limit: limit, Fields: ITEM_FIELDS, EnableUserData: true } });
  },

  /** Random songs by any of these artists (as album artist or track artist). Used by radio. */
  randomArtistSongs: (artistIds: string[], limit = 30) =>
    items({ ArtistIds: artistIds.join(','), IncludeItemTypes: 'Audio', SortBy: 'Random', Limit: limit, EnableTotalRecordCount: false }),

  /**
   * Random songs tagged with any of these genres, optionally leaving out some artists. Used by radio.
   * Prefers genre ids (the same filter InstantMix uses); falls back to names when ids are missing.
   */
  randomGenreSongs: (genres: { id?: string; name: string }[], opts: { excludeArtistIds?: string[]; limit?: number } = {}) => {
    const ids = genres.map((g) => g.id).filter(Boolean) as string[];
    return items({
      IncludeItemTypes: 'Audio',
      ...(ids.length === genres.length ? { GenreIds: ids.join(',') } : { Genres: genres.map((g) => g.name).join('|') }),
      ExcludeArtistIds: opts.excludeArtistIds?.length ? opts.excludeArtistIds.join(',') : undefined,
      SortBy: 'Random',
      Limit: opts.limit ?? 150,
      EnableTotalRecordCount: false,
    });
  },

  /**
   * Music genres with at least `minAlbums` albums, most albums first, each with its artist count and up
   * to 4 albums for a collage. One pass over all albums with Fields=Genres (1 request per 500 albums,
   * 4 at a time): an album's genres are the union of its songs' genres (AlbumMetadataService
   * EnableUpdatingGenresFromChildren, 10.9.11 and 12.2), and GenreItems carries the MusicGenre ids
   * (DtoService.GetGenreId → GetMusicGenreId) that GenreIds filters take. Artists = distinct album
   * artists of those albums. Collage albums: newest added first, ones with a cover.
   */
  genres: async (opts: { minAlbums?: number } = {}): Promise<MusicGenre[]> => {
    const albums = await albumGenrePass();
    const byGenre = new Map<string, { id: string; name: string; albums: Item[]; artists: Set<string> }>();
    for (const al of albums) {
      for (const g of al.GenreItems ?? []) {
        const k = normId(g.Id);
        const cur = byGenre.get(k) ?? { id: g.Id, name: g.Name, albums: [], artists: new Set<string>() };
        cur.albums.push(al);
        for (const a of al.AlbumArtists ?? []) cur.artists.add(normId(a.Id));
        byGenre.set(k, cur);
      }
    }
    return [...byGenre.values()]
      .filter((g) => g.albums.length >= (opts.minAlbums ?? 3))
      .map((g) => ({
        id: g.id,
        name: g.name,
        albumCount: g.albums.length,
        artistCount: g.artists.size,
        collage: g.albums.filter((a) => a.ImageTags?.Primary).slice(0, 4).map((a) => ({ id: a.Id, imageTag: a.ImageTags!.Primary! })),
      }))
      .sort((a, b) => b.albumCount - a.albumCount || a.name.localeCompare(b.name));
  },

  /**
   * Genre families (lib/genres.ts) with their albums: every artist gets ONE family from all their
   * albums' tags, and their albums (tagged or not) follow it, so a country singer's gospel album stays
   * Country and a metal band's orchestral album stays Metal. Artists with no tags at all fall back to
   * each album's own tags, else Other. Families with fewer than `minAlbums` are left out; Other last.
   */
  genreFamilies: async (opts: { minAlbums?: number } = {}): Promise<GenreFamilyInfo[]> => {
    const albums = await albumGenrePass();
    const tagsOf = (al: Item) => (al.GenreItems?.map((g) => g.Name) ?? al.Genres ?? []).filter(Boolean);
    // Each artist gets one family from all their albums' tags; their albums follow it (so one
    // orchestral album doesn't put a metal band under Classical). Untagged albums follow too.
    const artistTags = new Map<string, string[][]>();
    for (const al of albums) {
      const a = al.AlbumArtists?.[0];
      const tags = tagsOf(al);
      if (!a?.Id || !tags.length || /^various artists$/i.test(a.Name)) continue;
      artistTags.set(normId(a.Id), [...(artistTags.get(normId(a.Id)) ?? []), tags]);
    }
    const artistFam = new Map<string, GenreFamily>();
    for (const [id, lists] of artistTags) artistFam.set(id, artistFamily(lists));
    const familyOfAlbum = (al: Item): GenreFamily => {
      const a = al.AlbumArtists?.[0];
      const fromArtist = a?.Id ? artistFam.get(normId(a.Id)) : undefined;
      if (fromArtist && fromArtist.key !== 'other') return fromArtist;
      return mainFamily(tagsOf(al));
    };
    const fams = new Map<string, { fam: GenreFamily; ids: Map<string, string>; albums: Item[]; artists: Map<string, { Id: string; Name: string; albums: number }> }>();
    for (const al of albums) {
      const fam = familyOfAlbum(al);
      const cur = fams.get(fam.key) ?? { fam, ids: new Map<string, string>(), albums: [] as Item[], artists: new Map<string, { Id: string; Name: string; albums: number }>() };
      for (const g of al.GenreItems ?? []) if (familyOf(g.Name).key === fam.key) cur.ids.set(normId(g.Id), g.Id);
      cur.albums.push(al);
      for (const a of al.AlbumArtists ?? []) {
        if (!a?.Id || /^various artists$/i.test(a.Name)) continue;
        const e = cur.artists.get(normId(a.Id)) ?? { Id: a.Id, Name: a.Name, albums: 0 };
        e.albums++;
        cur.artists.set(normId(a.Id), e);
      }
      fams.set(fam.key, cur);
    }
    return [...fams.values()]
      .filter((f) => f.albums.length >= (opts.minAlbums ?? 3))
      .map((f) => ({
        key: f.fam.key,
        name: f.fam.name,
        genreIds: [...f.ids.values()],
        albumCount: f.albums.length,
        artistCount: f.artists.size,
        collage: f.albums.filter((a) => a.ImageTags?.Primary).slice(0, 4).map((a) => ({ id: a.Id, imageTag: a.ImageTags!.Primary! })),
        albums: [...f.albums].sort((a, b) => a.Name.localeCompare(b.Name)),
        artists: [...f.artists.values()]
          .sort((a, b) => b.albums - a.albums || a.Name.localeCompare(b.Name))
          .map((a) => ({ Id: a.Id, Name: a.Name, Type: 'MusicArtist' }) as Item),
      }))
      .sort((a, b) => Number(a.key === 'other') - Number(b.key === 'other') || b.albumCount - a.albumCount || a.name.localeCompare(b.name));
  },

  /**
   * Random songs from these albums (a family's radio and shuffle): GET /Items?AlbumIds=…&SortBy=Random,
   * up to 60 albums picked at random per call (about 2 kB of ids; no server limit on the count).
   * AlbumIds is not the same filter everywhere:
   * - 12.2 matches the song's direct parent (BaseItemRepository.TranslateQuery: ParentId in AlbumIds),
   *   so songs in disc subfolders ("CD1/") are missed: inside an album a subfolder resolves as a plain
   *   Folder (MusicAlbumResolver returns null under a MusicAlbum → FolderResolver).
   * - 10.9.11 matches by album *name* (SqliteItemRepository: Album in (select Name …)), so another
   *   album with the same title ("Greatest Hits") leaks in.
   * So results are kept only when the song's AlbumId (its real album, FindParent<MusicAlbum>) is in the
   * set, and passing the family's `genreIds` adds a second request that catches disc-folder songs.
   */
  songsFromAlbums: async (albumIds: string[], limit = 150, genreIds: string[] = []): Promise<ItemsResult> => {
    const inSet = new Set(albumIds.map(normId));
    const pick = shuffled(albumIds, Math.random).slice(0, 60);
    const reqs = [items({ IncludeItemTypes: 'Audio', AlbumIds: pick.join(','), SortBy: 'Random', Limit: limit, EnableTotalRecordCount: false })];
    if (genreIds.length) reqs.push(items({ IncludeItemTypes: 'Audio', GenreIds: genreIds.join(','), SortBy: 'Random', Limit: limit * 2, EnableTotalRecordCount: false }));
    const res = await Promise.allSettled(reqs);
    if (res.every((r) => r.status === 'rejected')) throw (res[0] as PromiseRejectedResult).reason;
    const seen = new Set<string>();
    const songs = res
      .flatMap((r) => (r.status === 'fulfilled' ? r.value.Items ?? [] : []))
      .filter((t) => t.AlbumId && inSet.has(normId(t.AlbumId)) && !seen.has(normId(t.Id)) && !!seen.add(normId(t.Id)));
    const out = shuffled(songs, Math.random).slice(0, limit);
    return { Items: out, TotalRecordCount: out.length };
  },

  /**
   * Albums in a music genre or family (several ids = any of them), paged with TotalRecordCount
   * (GET /Items?GenreIds=, 10.9+). Each album is returned once however many of the ids it carries:
   * GenreIds is a WHERE filter (12.2 WhereReferencedItem: item ids whose genre value is in the set;
   * 10.9.11 SqliteItemRepository: OR of "guid in (…)" clauses), so paging and totals stay right.
   */
  genreAlbums: (genreId: string | string[], opts: { startIndex?: number; limit?: number; sort?: AlbumSort } = {}) =>
    items({
      IncludeItemTypes: 'MusicAlbum',
      GenreIds: ([] as string[]).concat(genreId).join(','),
      StartIndex: opts.startIndex ?? 0,
      Limit: opts.limit ?? 60,
      EnableTotalRecordCount: true,
      ...ALBUM_SORTS[opts.sort ?? 'name'],
    }),

  /**
   * Album artists with albums in the genre, most albums there first (2 requests: the genre's albums
   * without images, then the artists by id, which also finds artists stored outside the library
   * folders). Not /Artists/AlbumArtists?GenreIds=: that matches the artist's own genres, the union of
   * everything they made (ArtistMetadataService), so a rock band with one jazz song is "jazz".
   */
  genreArtists: async (genreId: string | string[], limit = 20): Promise<(Item & { albumsInGenre: number })[]> => {
    const r = await items({ IncludeItemTypes: 'MusicAlbum', GenreIds: ([] as string[]).concat(genreId).join(','), Limit: 2000, Fields: '', EnableImages: false, EnableUserData: false, EnableTotalRecordCount: false });
    const count = new Map<string, { id: string; n: number }>();
    for (const al of r.Items ?? []) {
      for (const a of al.AlbumArtists ?? []) {
        const k = normId(a.Id);
        count.set(k, { id: a.Id, n: (count.get(k)?.n ?? 0) + 1 });
      }
    }
    const top = [...count.values()].sort((a, b) => b.n - a.n).slice(0, limit);
    if (!top.length) return [];
    const { userId } = currentSession();
    const res = await call<ItemsResult>('/Items', { params: { userId, Ids: top.map((t) => t.id).join(','), Fields: ITEM_FIELDS, EnableUserData: true, EnableTotalRecordCount: false } });
    const byId = new Map((res.Items ?? []).map((a) => [normId(a.Id), a]));
    return top.flatMap((t) => {
      const a = byId.get(normId(t.id));
      return a ? [{ ...a, albumsInGenre: t.n }] : [];
    });
  },

  shuffleAll: (limit = 150) => items({ IncludeItemTypes: 'Audio', SortBy: 'Random', Limit: limit }),

  /**
   * The song's lyrics (10.9+), or null when it has none. Jellyfin answers 404 both for "no lyrics" and
   * for a song this user can't see. Check Item.HasLyrics first to skip the request.
   */
  lyrics: async (itemId: string): Promise<Lyrics | null> => {
    try {
      return toLyrics(await call<LyricDto>(`/Audio/${itemId}/Lyrics`));
    } catch (e) {
      if (e instanceof JellyfinError && e.status === 404) return null;
      throw e;
    }
  },

  /** Music-only library search, used when there's no Twuanflix server. See searchMusicLibrary. */
  search: (term: string) => searchMusicLibrary(term),
};

// ---------- Search ----------
// Same approach as the server's searchLibrary (server/src/jellyfin.ts); keep the two in step.
// Jellyfin's searchTerm is a case- and accent-insensitive "contains" on the item's own Name only:
// no artist names (10.10+) and no punctuation folding ("mr brightside" misses "Mr. Brightside").

/** Lowercase, no accents, no apostrophes, other punctuation turned into spaces. */
const foldText = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/['\u2018\u2019\u02bc`\u00b4]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** iOS keyboards type curly quotes; Jellyfin 10.11 no longer folds them. */
const straightenQuotes = (s: string) =>
  s.replace(/[\u2018\u2019\u201b\u2032`\u00b4]/g, "'").replace(/[\u201c\u201d\u201e\u2033]/g, '"').replace(/[\u2013\u2014\u2015]/g, '-');

const STOPWORDS = new Set(['the', 'a', 'an', 'by', 'feat', 'ft', 'featuring', 'and', 'of', 'with']);

function requiredWords(q: string) {
  const words = foldText(q).split(' ').filter(Boolean);
  const kept = words.filter((w) => !STOPWORDS.has(w));
  return kept.length ? kept : words;
}

/** Up to 3 single words to search by, longest (most selective) first. */
function wordSearchTerms(q: string, max = 3) {
  const seen = new Set<string>();
  const out: { raw: string; len: number }[] = [];
  for (const w of straightenQuotes(q).split(/\s+/)) {
    const raw = w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    const key = foldText(raw);
    if (key.length < 2 || STOPWORDS.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push({ raw, len: key.length });
  }
  return out.sort((a, b) => b.len - a.len).slice(0, max).map((w) => w.raw);
}

/** Every query word starts some word of the title, artists or album ("killer" matches "Killers"). */
function matchesAllWords(i: Item, words: string[]) {
  const parts = [i.Name, i.Album, i.AlbumArtist, ...(i.Artists ?? []), ...(i.AlbumArtists ?? []).map((a) => a.Name), ...(i.ArtistItems ?? []).map((a) => a.Name)];
  const hay = foldText(parts.filter(Boolean).join(' ')).split(' ');
  return words.every((w) => hay.some((h) => h.startsWith(w)));
}

/**
 * Round 1 (4 parallel requests): artists via /Artists (what jellyfin-web does; /Items with
 * MusicArtist misses artists stored outside the library folders), albums, songs, playlists.
 * Round 2, only for multi-word queries with under 5 song hits (≤3 parallel requests): songs and
 * albums for each of the longest words, kept if title + artist + album contain every word.
 * Result order: artists, albums, songs, playlists; no duplicate ids.
 */
async function searchMusicLibrary(rawTerm: string): Promise<ItemsResult> {
  const term = straightenQuotes(rawTerm).trim();
  const { userId } = currentSession();
  const byType = (types: string, limit: number, SearchTerm = term) =>
    items({ SearchTerm, IncludeItemTypes: types, Limit: limit, EnableTotalRecordCount: false }).then((r) => r.Items ?? []);

  const round1 = await Promise.allSettled([
    call<ItemsResult>('/Artists', {
      params: { userId, SearchTerm: term, Limit: 8, Fields: ITEM_FIELDS, EnableUserData: true, EnableTotalRecordCount: false },
    }).then((r) => r.Items ?? []),
    byType('MusicAlbum', 12),
    byType('Audio', 25),
    byType('Playlist', 6),
  ]);
  if (round1.every((r) => r.status === 'rejected')) throw (round1[0] as PromiseRejectedResult).reason;
  const [artists, albums, songs, playlists] = round1.map((r) => (r.status === 'fulfilled' ? r.value : []));

  let wordAlbums: Item[] = [];
  let wordSongs: Item[] = [];
  const words = requiredWords(term);
  if (words.length >= 2 && songs.length < 5) {
    const batches = await Promise.allSettled(wordSearchTerms(term).map((w) => byType('Audio,MusicAlbum', 100, w)));
    const matched = batches.flatMap((b) => (b.status === 'fulfilled' ? b.value : [])).filter((i) => matchesAllWords(i, words));
    wordAlbums = matched.filter((i) => i.Type === 'MusicAlbum').slice(0, 12);
    wordSongs = matched.filter((i) => i.Type === 'Audio').slice(0, 25);
  }

  const seen = new Set<string>();
  const out: Item[] = [];
  for (const i of [...artists, ...albums, ...wordAlbums, ...songs, ...wordSongs, ...playlists]) {
    const key = i.Id.replace(/-/g, '').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(i);
  }
  return { Items: out, TotalRecordCount: out.length };
}

export type AlbumSort = 'name' | 'artist' | 'year' | 'added' | 'random';

export interface GenreFamilyInfo {
  key: string;
  name: string;
  /** The MusicGenre ids of this family's tags on its albums. */
  genreIds: string[];
  albumCount: number;
  artistCount: number;
  collage: { id: string; imageTag: string }[];
  /** The family's albums (each album is in one family), A–Z. */
  albums: Item[];
  /** Its album artists, most albums in the family first. */
  artists: Item[];
}

/**
 * Every album with its genres (Fields=Genres gives GenreItems with MusicGenre ids), newest added first,
 * no user data, one image type: 1 request per 500 albums, 4 at a time.
 */
async function albumGenrePass(): Promise<Item[]> {
  const { userId } = currentSession();
  const page = (start: number, total: boolean) =>
    call<{ Items: Item[]; TotalRecordCount?: number }>('/Items', {
      params: {
        userId, Recursive: true, IncludeItemTypes: 'MusicAlbum', Fields: 'Genres', SortBy: 'DateCreated,SortName', SortOrder: 'Descending',
        StartIndex: start, Limit: 500, EnableUserData: false, ImageTypeLimit: 1, EnableImageTypes: 'Primary', EnableTotalRecordCount: total,
      },
    });
  const first = await page(0, true);
  const albums = [...(first.Items ?? [])];
  const starts: number[] = [];
  for (let s = 500; s < Math.min(first.TotalRecordCount ?? 0, 50_000); s += 500) starts.push(s);
  for (let i = 0; i < starts.length; i += 4) {
    for (const r of await Promise.all(starts.slice(i, i + 4).map((st) => page(st, false)))) albums.push(...(r.Items ?? []));
  }
  return albums;
}

export interface MusicGenre {
  id: string;
  name: string;
  albumCount: number;
  artistCount: number;
  /** Up to 4 albums with a cover, for the 2×2 collage (imageUrl({ Id, ImageTags: { Primary } })). */
  collage: { id: string; imageTag: string }[];
}
const ALBUM_SORTS: Record<AlbumSort, Params> = {
  name: { SortBy: 'SortName', SortOrder: 'Ascending' },
  artist: { SortBy: 'AlbumArtist,ProductionYear,SortName', SortOrder: 'Ascending' },
  year: { SortBy: 'ProductionYear,SortName', SortOrder: 'Descending' },
  added: { SortBy: 'DateCreated', SortOrder: 'Descending' },
  random: { SortBy: 'Random' },
};

// ---------- Library actions ----------

export function setFavorite(itemId: string, favorite: boolean) {
  const { userId } = currentSession();
  return call<unknown>(`/UserFavoriteItems/${itemId}`, { method: favorite ? 'POST' : 'DELETE', params: { userId } });
}

/**
 * Creates a playlist only its owner can see. Jellyfin (10.9+) makes playlists public to every user on
 * the server unless IsPublic is false (CreatePlaylistDto defaults it to true).
 */
export function createPlaylist(name: string, itemIds: string[]) {
  const { userId } = currentSession();
  return call<{ Id: string }>('/Playlists', {
    method: 'POST',
    body: { Name: name, Ids: itemIds, UserId: userId, MediaType: 'Audio', IsPublic: false },
  });
}

export function addToPlaylist(playlistId: string, itemIds: string[]) {
  const { userId } = currentSession();
  return call<unknown>(`/Playlists/${playlistId}/Items`, { method: 'POST', params: { ids: itemIds.join(','), userId } });
}

// ---------- Media URLs ----------

export function imageUrl(item: Pick<Item, 'Id' | 'ImageTags' | 'AlbumId' | 'AlbumPrimaryImageTag'> | undefined, size = 400) {
  // Signed out while a picture is still on screen (sign-out with tiles showing): no picture, not an error.
  const jellyfinUrl = useSession.getState().session?.jellyfinUrl;
  if (!item || !jellyfinUrl) return undefined;
  const own = item.ImageTags?.Primary;
  const id = own ? item.Id : item.AlbumPrimaryImageTag ? item.AlbumId : item.Id;
  const tag = own ?? item.AlbumPrimaryImageTag;
  return `${jellyfinUrl}/Items/${id}/Images/Primary?fillHeight=${size}&fillWidth=${size}&quality=90${tag ? `&tag=${tag}` : ''}`;
}

// What each platform's native player can play without transcoding.
const DIRECT_CONTAINERS =
  Platform.OS === 'ios'
    ? 'mp3,aac,m4a|aac,m4a|alac,m4b|aac,flac,alac,wav'
    : 'mp3,aac,m4a|aac,m4b|aac,flac,wav,ogg|vorbis,ogg|opus,opus,webm|opus,webma';

/**
 * The phone's stream for a song.
 *
 * Original quality (maxBitrate 0): /Audio/{id}/universal, which plays the file as is (Range requests,
 * known length) whenever this phone can, else a progressive MP3. Unchanged since v0.1.
 *
 * A quality cap (Settings › Streaming quality): Jellyfin's audio HLS, /Audio/{id}/master.m3u8. Before,
 * the cap went through universal too, which turned every FLAC (anything over the cap) into a live
 * progressive MP3 (AudioHelper/ProgressiveFileStream, 12.2): no Content-Length, "Accept-Ranges: none". The
 * phone then didn't know the song's length (no seeking, lock screen without a duration), and when the
 * connection dropped, AVPlayer's ranged reconnect got the song again from 0 (a new ffmpeg job) and played
 * it on past its end. HLS fixes that on both phones: the variant playlist is VOD with every segment
 * listed from the song's length and #EXT-X-ENDLIST (12.2 DynamicHlsPlaylistGenerator), so the length is
 * known and seeking works; a dropped segment is just fetched again (ffmpeg restarts at that segment).
 * - The URL ends in .m3u8 because Android's expo-audio playlist picks the source type from the URL
 *   (MediaItem.fromUri + DefaultMediaSourceFactory → Util.inferContentType); /universal with
 *   TranscodingProtocol=hls would answer a playlist under a URL ExoPlayer reads as a progressive file.
 * - AAC in MPEG-TS segments, stereo, at the cap: what universal itself falls back to for HLS ("ts"), and
 *   what both AVPlayer and Media3 play. A file already AAC, stereo and within the cap is copied, not
 *   re-encoded (EncodingHelper.CanStreamCopyAudio: codec, channels, sample rate, bitrate). Everything else
 *   (FLAC, ALAC, Opus, MP3) is encoded to AAC; before, an MP3 under the cap played as is.
 * - The token rides in ApiKey (AVPlayer and ExoPlayer send no headers here); Jellyfin copies the whole
 *   query into main.m3u8 and every segment URL (DynamicHlsHelper, DynamicHlsPlaylistGenerator).
 * - master.m3u8 requires MediaSourceId: a song's only media source is its own id (no dashes).
 * Needs Jellyfin 10.9+ (the same route, parameters and VOD playlist from 10.9 to 12.2).
 */
export function streamUrl(itemId: string, playSessionId: string): string {
  const { jellyfinUrl, userId, token, deviceId } = currentSession();
  const { maxBitrate } = useSettings.getState();
  if (maxBitrate > 0) {
    const hls = new URLSearchParams({
      MediaSourceId: normId(itemId),
      DeviceId: deviceId,
      PlaySessionId: playSessionId,
      SegmentContainer: 'ts',
      AudioCodec: 'aac',
      AudioBitRate: String(maxBitrate),
      MaxStreamingBitrate: String(maxBitrate),
      MaxAudioChannels: '2',
      // ffmpeg's AAC encoder stops at 96 kHz, and 12.2 hands the rate to ffmpeg as is (-ar): hi-res FLAC
      // (176.4/192 kHz) would fail to encode. 48 kHz is what both phones play natively.
      AudioSampleRate: '48000',
      EnableAutoStreamCopy: 'true',
      AllowAudioStreamCopy: 'true',
      ApiKey: token,
    });
    return `${jellyfinUrl}/Audio/${itemId}/master.m3u8?${hls}`;
  }
  const qs = new URLSearchParams({
    UserId: userId,
    DeviceId: deviceId,
    PlaySessionId: playSessionId,
    MaxStreamingBitrate: String(999_999_999),
    Container: DIRECT_CONTAINERS,
    TranscodingContainer: 'mp3',
    TranscodingProtocol: 'http',
    AudioCodec: 'mp3',
    // ApiKey is accepted by every version from 10.9 to 12.2. (The old api_key only works with
    // Jellyfin's legacy auth turned on, and would just put the token in its logs twice.)
    ApiKey: token,
  });
  return `${jellyfinUrl}/Audio/${itemId}/universal?${qs}`;
}

// ---------- Downloads (songs saved to the phone for offline play) ----------
// Two kinds of URL, both a single file from one plain GET, authenticated by ApiKey in the query (read
// by AuthorizationContext on 10.9 through 12.2, legacy auth on or off), so no headers are needed:
//  - the original file: GET /Items/{id}/Download. Needs the user's "Allow media downloading" policy
//    (403 without it) and access to the item (404 otherwise); 400 when the song isn't a local file.
//    Sends Content-Length and supports Range. Jellyfin adds one Activity log entry per song.
//  - a transcode to MP3: GET /Audio/{id}/stream.mp3?static=false. ffmpeg writes constant-bitrate MP3
//    (unless the admin turned on "Enable VBR audio encoding" on 10.9) with ID3 tags; no
//    Content-Length, Accept-Ranges: none, so a failed download restarts from zero. MP3 because both
//    phones seek in a saved MP3; Jellyfin's M4A transcode is fragmented (-movflags empty_moov) and
//    raw AAC (ADTS) isn't seekable in ExoPlayer.

/** Original files each phone plays from disk: extension → audio codecs (empty = any). */
const DOWNLOAD_PLAYABLE: Record<string, string[]> =
  Platform.OS === 'android'
    ? { mp3: [], m4a: ['aac'], m4b: ['aac'], mp4: ['aac'], aac: [], flac: [], wav: [], ogg: ['vorbis', 'opus', 'flac'], oga: ['vorbis', 'opus', 'flac'], opus: [], webm: ['opus', 'vorbis'], webma: ['opus', 'vorbis'] }
    : { mp3: [], m4a: ['aac', 'alac'], m4b: ['aac', 'alac'], mp4: ['aac', 'alac'], aac: [], flac: [], wav: [] };

const LOSSY_CODECS = ['mp3', 'aac', 'vorbis', 'opus'];

const MIME_TYPES: Record<string, string> = {
  mp3: 'audio/mpeg', m4a: 'audio/mp4', m4b: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac',
  wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', webm: 'audio/webm', webma: 'audio/webm',
};

/** The parts of a MediaSourceInfo (GET /Items?Fields=MediaSources) used to plan a download. */
export interface DownloadSourceInfo {
  Path?: string;
  Container?: string;
  /** Size of the original file in bytes. */
  Size?: number;
  /** Total bitrate, bits/s. */
  Bitrate?: number;
  RunTimeTicks?: number;
  MediaStreams?: { Type?: string; Codec?: string; BitRate?: number; Channels?: number }[];
}

export interface DownloadTarget {
  itemId: string;
  /** A plain GET to this URL returns the whole file. The token is in the query (ApiKey). */
  url: string;
  /** Not needed (the URL carries the token); for download APIs that want headers anyway. */
  headers?: Record<string, string>;
  /** File extension without the dot: the original file's, or "mp3" for a transcode. */
  extension: string;
  mimeType: string;
  /** false: the original file, byte for byte. true: an MP3 Jellyfin encodes on the fly. */
  transcoded: boolean;
  /** Exact size from Jellyfin (original files only). */
  sizeBytes?: number;
  /** bitrate × duration, within a few percent for Jellyfin's constant-bitrate MP3 (transcodes only). */
  estimatedBytes?: number;
  /** Bits/s of the saved file, when known. */
  bitrate?: number;
}

/**
 * Where to download one song from. `quality` is the streaming-quality value (Settings.maxBitrate:
 * 0 = original, else a bitrate cap). Without `source` (MediaSources unknown) it always transcodes.
 *  - original: the original file if this phone plays it from disk, else MP3 at 320 kbps.
 *  - a cap: the original file if it is lossy, playable and already at or under the cap, else MP3 at
 *    the cap. Jellyfin limits MP3 to 128 kbps per channel, so "320" gives 256 kbps for stereo.
 * Pass `forceTranscode` to retry after the original download was refused (400/403).
 * Every call gets its own PlaySessionId, so parallel downloads never share a transcode job.
 */
export function downloadUrl(
  itemId: string,
  quality: number,
  source?: DownloadSourceInfo,
  opts: { forceTranscode?: boolean } = {},
): DownloadTarget {
  const { jellyfinUrl, token, deviceId } = currentSession();
  const audio = source?.MediaStreams?.find((s) => s.Type === 'Audio');
  const codec = audio?.Codec?.toLowerCase();
  const ext = (source?.Path?.match(/\.([a-z0-9]+)$/i)?.[1] ?? source?.Container?.split(',')[0] ?? '').toLowerCase();
  const codecs = DOWNLOAD_PLAYABLE[ext];
  const playable = !!source && !!codecs && (codecs.length === 0 || (!!codec && codecs.includes(codec)));
  const sourceBitrate = audio?.BitRate ?? source?.Bitrate;
  const lossy = !!codec && LOSSY_CODECS.includes(codec);
  const keepOriginal =
    !opts.forceTranscode && playable && (quality === 0 || (lossy && !!sourceBitrate && sourceBitrate <= quality * 1.05));
  const seconds = ticksToSeconds(source?.RunTimeTicks);

  if (keepOriginal) {
    return {
      itemId,
      url: `${jellyfinUrl}/Items/${itemId}/Download?${new URLSearchParams({ ApiKey: token })}`,
      extension: ext,
      mimeType: MIME_TYPES[ext] ?? 'application/octet-stream',
      transcoded: false,
      sizeBytes: source?.Size,
      estimatedBytes: source?.Size ? undefined : sourceBitrate && seconds ? Math.round((sourceBitrate / 8) * seconds) : undefined,
      bitrate: sourceBitrate,
    };
  }

  const requested = quality || 320_000;
  // GetAudioBitrateParam (10.9 to 12.2): MP3 gets at most 128 kbps per channel (stereo when unknown).
  const bitrate = Math.min(requested, 128_000 * Math.min(audio?.Channels ?? 2, 2));
  const qs = new URLSearchParams({
    static: 'false',
    audioCodec: 'mp3',
    audioBitRate: String(requested),
    // Downmix anything bigger to stereo; MP3 can't carry more.
    maxAudioChannels: '2',
    // 10.10+: constant bitrate even if the admin enabled VBR (10.9 ignores it).
    enableAudioVbrEncoding: 'false',
    deviceId,
    playSessionId: randomHex(),
    ApiKey: token,
  });
  return {
    itemId,
    url: `${jellyfinUrl}/Audio/${itemId}/stream.mp3?${qs}`,
    extension: 'mp3',
    mimeType: 'audio/mpeg',
    transcoded: true,
    estimatedBytes: seconds ? Math.round((bitrate / 8) * seconds) : undefined,
    bitrate,
  };
}

/**
 * Download plans for many songs (an album or playlist) with one request per 50 songs, in the order
 * given; for the "x MB" estimate before downloading too. Songs the user can't see are left out.
 */
export async function downloadTargets(itemIds: string[], quality: number): Promise<DownloadTarget[]> {
  const { userId } = currentSession();
  const byId = new Map<string, DownloadSourceInfo | undefined>();
  for (let i = 0; i < itemIds.length; i += 50) {
    const res = await call<{ Items: { Id: string; MediaSources?: DownloadSourceInfo[] }[] }>('/Items', {
      params: { userId, Ids: itemIds.slice(i, i + 50).join(','), Fields: 'MediaSources', EnableImages: false, EnableUserData: false },
    });
    for (const it of res.Items ?? []) byId.set(normId(it.Id), it.MediaSources?.[0]);
  }
  return itemIds.filter((id) => byId.has(normId(id))).map((id) => downloadUrl(id, quality, byId.get(normId(id))));
}

const normId = (id: string) => id.replace(/-/g, '').toLowerCase();

/** Local calendar day, "2026-11-22". */
const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;

/** Small seeded PRNG (FNV-1a hash of the key, then mulberry32): same key, same sequence. */
function seededRandom(key: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(arr: T[], rand: () => number): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function randomHex() {
  let s = '';
  for (let i = 0; i < 32; i++) s += Math.floor(Math.random() * 16).toString(16);
  return s;
}

// ---------- Playback reporting (play counts, "recently played", scrobbler plugins) ----------

const TICKS_PER_SECOND = 10_000_000;
export const ticksToSeconds = (t?: number) => (t ? t / TICKS_PER_SECOND : 0);

export function reportPlayback(
  event: 'start' | 'progress' | 'stopped',
  info: {
    itemId: string;
    positionSeconds: number;
    isPaused: boolean;
    playSessionId: string;
    /** 'DirectPlay' for a downloaded file (shown in the dashboard's session list only). */
    playMethod?: 'DirectPlay' | 'DirectStream' | 'Transcode';
  },
) {
  const path = { start: '/Sessions/Playing', progress: '/Sessions/Playing/Progress', stopped: '/Sessions/Playing/Stopped' }[event];
  return call<unknown>(path, {
    method: 'POST',
    body: {
      ItemId: info.itemId,
      PositionTicks: Math.round(info.positionSeconds * TICKS_PER_SECOND),
      IsPaused: info.isPaused,
      PlaySessionId: info.playSessionId,
      CanSeek: true,
      PlayMethod: info.playMethod ?? 'DirectStream',
    },
  }).catch(() => undefined); // never let reporting break playback (offline, server down, 4xx)
}

/**
 * Records one finished play with the time it happened: POST /UserPlayedItems/{id}?datePlayed= (10.9+).
 * With a date Jellyfin adds 1 to PlayCount and sets LastPlayedDate to it (BaseItem.MarkPlayed), so
 * plays made offline can be sent later without landing at "now". It raises no playback events, so plugins
 * that scrobble from playback (e.g. Last.fm for songs) don't see it; it saves with reason TogglePlayed,
 * which the Trakt plugin does act on for movies and episodes (PostSetWatched, on by default: a history
 * entry with watched_at = LastPlayedDate). Resolves false when it couldn't be sent (keep it and try again later).
 */
export async function markPlayed(itemId: string, playedAt: Date): Promise<boolean> {
  try {
    const { userId } = currentSession();
    await call<unknown>(`/UserPlayedItems/${itemId}`, { method: 'POST', params: { userId, datePlayed: playedAt.toISOString() } });
    return true;
  } catch {
    return false;
  }
}

// ---------- Video (movies and TV) ----------
// Every call here works on Jellyfin 10.9 through 12.2 (checked against the 10.9.11 and 12.2 source) and
// runs as the signed-in user, so Jellyfin's library access and parental controls apply.

/** The BaseItemDto fields the Watch screens use (Movie, Series, Season, Episode, and library folders). */
export interface VideoItem {
  Id: string;
  Name: string;
  Type: 'Movie' | 'Series' | 'Season' | 'Episode' | 'CollectionFolder' | string;
  /** Library folders only (UserViews): 'movies' or 'tvshows'. */
  CollectionType?: string;
  ProductionYear?: number;
  PremiereDate?: string;
  RunTimeTicks?: number;
  /** "PG-13", "TV-MA". */
  OfficialRating?: string;
  /** 0–10. */
  CommunityRating?: number;
  Overview?: string;
  Genres?: string[];
  GenreItems?: { Id: string; Name: string }[];
  SeriesId?: string;
  SeriesName?: string;
  SeasonId?: string;
  SeasonName?: string;
  /** Episode number (episodes) or season number (seasons). */
  IndexNumber?: number;
  /** Season number (episodes). */
  ParentIndexNumber?: number;
  /** Seasons in a series, episodes in a season. */
  ChildCount?: number;
  /** Series/seasons, only with Fields=RecursiveItemCount: episodes on disk (no missing ones), specials included. */
  RecursiveItemCount?: number;
  UserData?: {
    PlaybackPositionTicks?: number;
    PlayCount?: number;
    Played?: boolean;
    /** 0–100; only while partly watched (or, for series/seasons, the share of episodes watched). */
    PlayedPercentage?: number;
    IsFavorite?: boolean;
    /** Series and seasons: episodes not watched yet. */
    UnplayedItemCount?: number;
    LastPlayedDate?: string;
  };
  ImageTags?: { Primary?: string; Thumb?: string; Logo?: string; Banner?: string };
  BackdropImageTags?: string[];
  ParentBackdropItemId?: string;
  ParentBackdropImageTags?: string[];
  ParentThumbItemId?: string;
  ParentThumbImageTag?: string;
  ParentLogoItemId?: string;
  ParentLogoImageTag?: string;
  SeriesPrimaryImageTag?: string;
  SeriesThumbImageTag?: string;
  /** Only with Fields=Tags: for TMDB items, its keywords ("anime", "time travel"), plus tags set by hand or NFO. */
  Tags?: string[];
  /** Only with Fields=ProductionLocations: TMDB production countries ("Japan"). Movies only; TMDB series never set it. */
  ProductionLocations?: string[];
  /** Only with Fields=OriginalTitle: the title in its original language and script ("シュタインズ・ゲート"). */
  OriginalTitle?: string;
  /** Only with Fields=Studios: production companies (and, for series, networks). */
  Studios?: { Name: string; Id: string }[];
  /** 12.x only, no Fields needed: TMDB original_language ("ja"). Missing on 10.9–10.11, and on items not refreshed since. */
  OriginalLanguage?: string;
  /** Only with Fields=ProviderIds: { Tmdb, Imdb, Tvdb, AniDB?, AniList? … }. */
  ProviderIds?: Record<string, string>;
  /** Only with Fields=DateCreated. */
  DateCreated?: string;
  /** Series/seasons, only with Fields=DateLastMediaAdded: when the newest episode was added. */
  DateLastMediaAdded?: string;
  /** Width / height of the Primary image (posters ~0.67, episode stills ~1.78). */
  PrimaryImageAspectRatio?: number;
  /** Image type → tag → BlurHash. Jellyfin fills it whenever images are included (no Fields needed). */
  ImageBlurHashes?: Partial<Record<'Primary' | 'Backdrop' | 'Thumb' | 'Logo', Record<string, string>>>;
}

/** One media segment (GET /MediaSegments/{id}), ticks turned into seconds. Jellyfin's MediaSegmentType names. */
export type MediaSegmentType = 'Intro' | 'Outro' | 'Recap' | 'Preview' | 'Commercial' | 'Unknown';
export interface MediaSegment {
  type: MediaSegmentType;
  start: number;
  end: number;
}
const SEGMENT_TYPES: readonly MediaSegmentType[] = ['Intro', 'Outro', 'Recap', 'Preview', 'Commercial', 'Unknown'];

export interface VideoItemsResult {
  Items: VideoItem[];
  TotalRecordCount: number;
  StartIndex?: number;
}

export type VideoSort = 'name' | 'added' | 'year' | 'rating' | 'random';

const VIDEO_FIELDS = 'PrimaryImageAspectRatio,Overview,Genres,ChildCount';

const videoSorts = (type: 'Movie' | 'Series'): Record<VideoSort, Params> => ({
  name: { SortBy: 'SortName', SortOrder: 'Ascending' },
  // Series: when an episode was last added, so a show with a new episode comes first.
  added: { SortBy: type === 'Series' ? 'DateLastContentAdded,SortName' : 'DateCreated,SortName', SortOrder: 'Descending' },
  year: { SortBy: 'ProductionYear,PremiereDate,SortName', SortOrder: 'Descending' },
  rating: { SortBy: 'CommunityRating,SortName', SortOrder: 'Descending' },
  random: { SortBy: 'Random' },
});

function videoItems(params: Params) {
  const { userId } = currentSession();
  return call<VideoItemsResult>('/Items', {
    params: { userId, Recursive: true, Fields: VIDEO_FIELDS, EnableUserData: true, ...params },
  });
}

const VIDEO_COLLECTIONS = ['movies', 'tvshows'];

export const video = {
  /** The user's movie and TV libraries (GET /UserViews), in the user's own order. */
  libraries: async (): Promise<VideoItem[]> => {
    const { userId } = currentSession();
    const r = await call<VideoItemsResult>('/UserViews', { params: { userId } });
    return (r.Items ?? []).filter((v) => VIDEO_COLLECTIONS.includes(v.CollectionType ?? ''));
  },

  /**
   * Recently added in one library (GET /Items/Latest, answers a plain array). In a TV library, new
   * episodes of one show are grouped into the series (groupItems, the default).
   */
  latest: (libraryId: string, limit = 20) => {
    const { userId } = currentSession();
    return call<VideoItem[]>('/Items/Latest', { params: { userId, ParentId: libraryId, Limit: limit, Fields: VIDEO_FIELDS, EnableUserData: true } });
  },

  movies: (libraryId: string, opts: { sort?: VideoSort; startIndex?: number; limit?: number } = {}) =>
    videoItems({
      ParentId: libraryId,
      IncludeItemTypes: 'Movie',
      StartIndex: opts.startIndex ?? 0,
      Limit: opts.limit ?? 60,
      EnableTotalRecordCount: true,
      ...videoSorts('Movie')[opts.sort ?? 'name'],
    }),

  series: (libraryId: string, opts: { sort?: VideoSort; startIndex?: number; limit?: number } = {}) =>
    videoItems({
      ParentId: libraryId,
      IncludeItemTypes: 'Series',
      StartIndex: opts.startIndex ?? 0,
      Limit: opts.limit ?? 60,
      EnableTotalRecordCount: true,
      ...videoSorts('Series')[opts.sort ?? 'name'],
    }),

  item: (id: string) => {
    const { userId } = currentSession();
    return call<VideoItem>(`/Items/${id}`, { params: { userId, Fields: `${VIDEO_FIELDS},ProviderIds` } });
  },

  /** A series' seasons in order (GET /Shows/{id}/Seasons). Specials come as season 0. */
  seasons: async (seriesId: string): Promise<VideoItem[]> => {
    const { userId } = currentSession();
    const r = await call<VideoItemsResult>(`/Shows/${seriesId}/Seasons`, { params: { userId, Fields: VIDEO_FIELDS, EnableUserData: true } });
    return r.Items ?? [];
  },

  /** A season's episodes in order (GET /Shows/{id}/Episodes?seasonId=). Leaves out "missing" episodes. */
  episodes: async (seriesId: string, seasonId: string): Promise<VideoItem[]> => {
    const { userId } = currentSession();
    const r = await call<VideoItemsResult>(`/Shows/${seriesId}/Episodes`, {
      params: { userId, seasonId, IsMissing: false, Fields: VIDEO_FIELDS, EnableUserData: true },
    });
    return r.Items ?? [];
  },

  /**
   * The episode after this one in the show (next season too), or null for a movie, the last episode, or
   * on error. GET /Shows/{seriesId}/Episodes?startItemId=&IsMissing=false&Limit=2 (10.9+), the same call
   * jellyfin-web makes to queue the rest of a show. Jellyfin lists the whole show in its own order:
   * seasons by number with Specials (season 0) first, each season in aired order, and (with the server
   * setting "Display specials within seasons", on by default) a special that has "airs before/after"
   * data placed inside its season instead of in season 0 (Series.GetEpisodes). Missing and
   * virtual/unaired episodes are left out (IsMissing=false). startItemId skips to this episode and
   * includes it, so the answer is [this, next].
   * On 10.9–10.11 an alternate version of an episode isn't in the list (12.x maps it to its primary
   * version), so the answer is empty; then the full list is read and the episode found by season and number.
   */
  nextEpisode: async (itemId: string): Promise<VideoItem | null> => {
    try {
      const { userId } = currentSession();
      const item = await video.item(itemId);
      if (item.Type !== 'Episode' || !item.SeriesId) return null;
      const list = (opts: Params) =>
        call<VideoItemsResult>(`/Shows/${item.SeriesId}/Episodes`, {
          params: { userId, IsMissing: false, Fields: VIDEO_FIELDS, EnableUserData: true, ...opts },
        }).then((r) => r.Items ?? []);
      const fromHere = await list({ startItemId: item.Id, Limit: 2 });
      if (fromHere.length) return fromHere[1] ?? null;
      const whole = await list({});
      const at = whole.findIndex(
        (e) => normId(e.Id) === normId(item.Id) || (e.SeasonId === item.SeasonId && e.IndexNumber === item.IndexNumber && e.IndexNumber !== undefined),
      );
      return at >= 0 ? whole[at + 1] ?? null : null;
    } catch {
      return null;
    }
  },

  /**
   * Intro/credits/etc. positions for an item, in seconds, sorted by start (GET /MediaSegments/{id},
   * 10.10+). Jellyfin itself makes no segments: they come from a segment provider plugin (the official
   * "Chapter Segments Provider", which reads chapter names, or the third-party Intro Skipper), so a server
   * without one answers []. 10.9 has no such endpoint (404), and an item the user can't see is 404 too;
   * both give []. Never throws.
   */
  segments: async (itemId: string): Promise<MediaSegment[]> => {
    try {
      const r = await call<{ Items?: { Type?: string; StartTicks?: number; EndTicks?: number }[] }>(`/MediaSegments/${itemId}`);
      return (r?.Items ?? [])
        .map((s) => ({
          type: (SEGMENT_TYPES as readonly string[]).includes(s.Type ?? '') ? (s.Type as MediaSegmentType) : 'Unknown',
          start: (s.StartTicks ?? 0) / TICKS_PER_SECOND,
          end: (s.EndTicks ?? 0) / TICKS_PER_SECOND,
        }))
        .filter((s) => s.end > s.start)
        .sort((a, b) => a.start - b.start);
    } catch {
      return [];
    }
  },

  /**
   * The user's Jellyfin setting "Play next episode automatically" (UserConfiguration.EnableNextEpisodeAutoPlay,
   * from GET /Users/Me or the login answer, 10.9+; Jellyfin's default is on). Remembered per token for
   * the app run, so a change made in another client shows after a restart. True when unknown.
   */
  autoplayNext: async (): Promise<boolean> => {
    try {
      const { token } = currentSession();
      if (autoplaySetting?.token === token) return autoplaySetting.value;
      const value = (await usersMe()).Configuration?.EnableNextEpisodeAutoPlay;
      if (typeof value !== 'boolean') return true;
      autoplaySetting = { token, value };
      return value;
    } catch {
      return true;
    }
  },

  /** Movies and episodes started but not finished, last watched first (GET /UserItems/Resume). */
  continueWatching: async (limit = 20): Promise<VideoItem[]> => {
    const { userId } = currentSession();
    const r = await call<VideoItemsResult>('/UserItems/Resume', {
      params: { userId, mediaTypes: 'Video', Limit: limit, Fields: VIDEO_FIELDS, EnableUserData: true, EnableTotalRecordCount: false },
    });
    return r.Items ?? [];
  },

  /**
   * The next episode to watch per show (GET /Shows/NextUp). Without seriesId: across all shows, leaving
   * out half-watched episodes (those are in continueWatching) and shows already finished. With seriesId:
   * the one episode the show page's "Play" button should start, half-watched included.
   */
  nextUp: async (limit = 20, seriesId?: string): Promise<VideoItem[]> => {
    const { userId } = currentSession();
    const r = await call<VideoItemsResult>('/Shows/NextUp', {
      params: {
        userId,
        seriesId,
        Limit: limit,
        Fields: VIDEO_FIELDS,
        EnableUserData: true,
        enableResumable: !!seriesId,
        enableRewatching: false,
        // Shows nobody has touched for a year drop out of Next up (a show's own page still finds it).
        nextUpDateCutoff: seriesId ? undefined : new Date(Date.now() - 365 * 86_400_000).toISOString(),
        EnableTotalRecordCount: false,
      },
    });
    return r.Items ?? [];
  },

  /**
   * The episodes this user watched most recently, newest first (GET /Items, Filters=IsPlayed,
   * SortBy=DatePlayed: the recap's query, 10.9+). /Shows/NextUp doesn't say when a show was last
   * watched; each row's SeriesId and UserData.LastPlayedDate do, so the TV can put Next up and Continue
   * watching in one row by time. A show last watched before these rows has no date here.
   */
  lastWatchedEpisodes: async (limit = 100): Promise<VideoItem[]> => {
    const r = await videoItems({ IncludeItemTypes: 'Episode', Filters: 'IsPlayed', SortBy: 'DatePlayed', SortOrder: 'Descending', Limit: limit, Fields: undefined, EnableImages: false, EnableTotalRecordCount: false });
    return r.Items ?? [];
  },

  /**
   * Favorite movies and shows across all libraries, A to Z (GET /Items?Filters=IsFavorite, 10.9+), for
   * Library › Favorites. Seasons and episodes are left out (IncludeItemTypes).
   */
  favorites: async (limit = 60): Promise<VideoItem[]> => {
    const r = await videoItems({ IncludeItemTypes: 'Movie,Series', Filters: 'IsFavorite', SortBy: 'SortName', SortOrder: 'Ascending', Limit: limit, EnableTotalRecordCount: false });
    return r.Items ?? [];
  },

  /**
   * Movies and shows from every library, newest first (2 requests in parallel, 10.9+): movies by
   * DateCreated, shows by DateLastContentAdded = when their newest episode arrived (Folder
   * DateLastMediaAdded, set from the children's DateCreated on refresh, MetadataService). Not
   * /Items/Latest: without a ParentId it groups by the *first* library's type (UserViewManager
   * GetLatestItems), and a show with one new episode comes back as that episode.
   */
  recentlyAdded: async (limit = 20): Promise<VideoItem[]> => {
    const fields = `${VIDEO_FIELDS},DateCreated,DateLastMediaAdded`;
    const [m, sr] = await Promise.all([
      videoItems({ IncludeItemTypes: 'Movie', SortBy: 'DateCreated,SortName', SortOrder: 'Descending', Limit: limit, Fields: fields, EnableTotalRecordCount: false }),
      videoItems({ IncludeItemTypes: 'Series', SortBy: 'DateLastContentAdded,SortName', SortOrder: 'Descending', Limit: limit, Fields: fields, EnableTotalRecordCount: false }),
    ]);
    const when = (x: VideoItem) => jfTime(x.Type === 'Series' ? x.DateLastMediaAdded ?? x.DateCreated : x.DateCreated) ?? 0;
    return [...(m.Items ?? []), ...(sr.Items ?? [])].sort((a, b) => when(b) - when(a)).slice(0, limit);
  },

  /**
   * Genres across all movie and TV libraries with their title counts (1 request): GET /Genres with
   * IncludeItemTypes=Movie,Series, which also returns MovieCount/SeriesCount per genre (10.9.11
   * GenresController → CreateQueryResult when includeItemTypes is set; 12.2 adds ItemFields.ItemCounts
   * itself). Counts are the user's visible titles (LibraryManager.GetGenres → AddUserToQuery).
   * Jellyfin can't sort by count, so this sorts here: most titles first, then name.
   */
  genreRows: async (opts: { minTitles?: number; maxRows?: number } = {}): Promise<{ id: string; name: string; count: number }[]> => {
    const { userId } = currentSession();
    const r = await call<{ Items: { Id: string; Name: string; MovieCount?: number; SeriesCount?: number }[] }>('/Genres', {
      params: { userId, IncludeItemTypes: 'Movie,Series', Recursive: true, SortBy: 'SortName', EnableImages: false, EnableTotalRecordCount: false },
    });
    return (r.Items ?? [])
      .map((g) => ({ id: g.Id, name: g.Name, count: (g.MovieCount ?? 0) + (g.SeriesCount ?? 0) }))
      .filter((g) => g.count >= (opts.minTitles ?? 6))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      .slice(0, opts.maxRows ?? 10);
  },

  /**
   * Movies and shows in one genre across all libraries, paged (TotalRecordCount), for "See all".
   * IncludeItemTypes keeps music out. "added" sorts both by DateCreated (DateLastContentAdded is only
   * set on folders, so movies would all sort last).
   */
  genreTitles: (genreId: string, opts: { sort?: VideoSort; startIndex?: number; limit?: number } = {}) =>
    videoItems({
      GenreIds: genreId,
      IncludeItemTypes: 'Movie,Series',
      StartIndex: opts.startIndex ?? 0,
      Limit: opts.limit ?? 60,
      EnableTotalRecordCount: true,
      ...videoSorts('Movie')[opts.sort ?? 'name'],
    }),

  /**
   * A genre row's posters, a different set and order each day (Jellyfin's Random sort can't be seeded).
   * Reads `pool` titles A to Z from a day-based starting point (wrapping round: 1 or 2 requests), then
   * shuffles them with the same seed and keeps `limit`. Over days it walks the whole genre. `total` is
   * the genre's count from genreRows.
   */
  genreRow: async (genreId: string, total: number, opts: { limit?: number; pool?: number; now?: Date } = {}): Promise<VideoItem[]> => {
    const limit = opts.limit ?? 20, pool = Math.min(opts.pool ?? 60, Math.max(total, 1));
    const rand = seededRandom(`${dayKey(opts.now ?? new Date())}|${normId(genreId)}`);
    const start = total > pool ? Math.floor(rand() * total) : 0;
    const page = (startIndex: number, n: number) =>
      videoItems({ GenreIds: genreId, IncludeItemTypes: 'Movie,Series', SortBy: 'SortName', SortOrder: 'Ascending', StartIndex: startIndex, Limit: n, EnableTotalRecordCount: false }).then((r) => r.Items ?? []);
    const first = await page(start, pool);
    const rest = first.length < pool && start > 0 ? await page(0, Math.min(pool - first.length, start)) : [];
    return shuffled([...first, ...rest], rand).slice(0, limit);
  },

  /**
   * Every movie and show the user can see, A to Z, with what categorising needs (Genres in the
   * provider's order, Tags, ProductionLocations, OriginalTitle, Studios, ProviderIds; OriginalLanguage
   * comes without Fields on 12.x) and what VideoTile needs (images, UserData, year, rating, DateCreated).
   * 1 request per 500 titles, 4 at a time.
   */
  catalog: async (): Promise<VideoItem[]> => {
    const page = (start: number, total: boolean) =>
      videoItems({
        IncludeItemTypes: 'Movie,Series',
        Fields: `${VIDEO_FIELDS},Tags,ProductionLocations,OriginalTitle,Studios,ProviderIds,DateCreated,DateLastMediaAdded`,
        SortBy: 'SortName', SortOrder: 'Ascending', StartIndex: start, Limit: 500, ImageTypeLimit: 1, EnableTotalRecordCount: total,
      });
    const first = await page(0, true);
    const out = [...(first.Items ?? [])];
    const starts: number[] = [];
    for (let st = 500; st < Math.min(first.TotalRecordCount ?? 0, 50_000); st += 500) starts.push(st);
    for (let i = 0; i < starts.length; i += 4) {
      for (const r of await Promise.all(starts.slice(i, i + 4).map((st) => page(st, false)))) out.push(...(r.Items ?? []));
    }
    const seen = new Set<string>();
    return out.filter((x) => !seen.has(normId(x.Id)) && !!seen.add(normId(x.Id)));
  },

  /** Genres used in one library (GET /Genres), with their ids for byGenre. */
  genres: async (libraryId: string): Promise<{ Id: string; Name: string }[]> => {
    const { userId } = currentSession();
    const r = await call<VideoItemsResult>('/Genres', { params: { userId, ParentId: libraryId, SortBy: 'SortName', EnableTotalRecordCount: false } });
    return (r.Items ?? []).map((g) => ({ Id: g.Id, Name: g.Name }));
  },

  byGenre: (libraryId: string, genreId: string, opts: { type?: 'Movie' | 'Series'; sort?: VideoSort; startIndex?: number; limit?: number } = {}) =>
    videoItems({
      ParentId: libraryId,
      GenreIds: genreId,
      IncludeItemTypes: opts.type ?? 'Movie,Series',
      StartIndex: opts.startIndex ?? 0,
      Limit: opts.limit ?? 60,
      EnableTotalRecordCount: true,
      ...videoSorts(opts.type ?? 'Movie')[opts.sort ?? 'name'],
    }),

  // Playback (defined below; also exported on their own).
  playbackInfo: (itemId: string, opts?: Parameters<typeof playbackInfo>[1]) => playbackInfo(itemId, opts),
  reportVideo: (event: Parameters<typeof reportVideo>[0], info: Parameters<typeof reportVideo>[1]) => reportVideo(event, info),
  setPlayed: (itemId: string, played: boolean) => setPlayed(itemId, played),
  removeFromResume: (itemId: string) => removeFromResume(itemId),
  stopTranscode: (playSessionId: string) => stopTranscode(playSessionId),
  switchTracks: (...args: Parameters<typeof switchTracks>) => switchTracks(...args),

  // Downloads (defined below, "Video downloads").
  downloadPlan: (itemId: string, opts: { streamBaseUrl?: string; remux?: boolean } = {}) => downloadPlan(itemId, opts),
  downloadCheck: (itemIds: string[], opts: { remux?: boolean } = {}) => downloadCheck(itemIds, opts),
  syncOfflinePlay: (p: OfflinePlay) => syncOfflinePlay(p),
  checkDownloads: (entries: { itemId: string; mediaSourceId: string; sizeBytes: number }[]) => checkDownloads(entries),
};

export type VideoImageKind = 'poster' | 'backdrop' | 'thumb' | 'logo';

/**
 * Image URL for a movie, show, season or episode, or undefined when there is none (show a placeholder).
 *  - poster (2:3): own Primary; seasons and episodes fall back to the series poster. An episode's own
 *    Primary is its 16:9 still.
 *  - backdrop (16:9 art): own Backdrop, else the parent's (episodes and seasons: the series').
 *  - thumb (16:9 card): episode still, else own Thumb, else the parent's Thumb, else a backdrop.
 *  - logo (title art, transparent): own Logo, else the series'.
 * `width` is in pixels (pass layout width × pixel ratio); Jellyfin scales down and keeps the ratio.
 */
export function videoImageUrl(item: VideoItem | undefined, kind: VideoImageKind, width = 400): string | undefined {
  const jellyfinUrl = useSession.getState().session?.jellyfinUrl;
  if (!item || !jellyfinUrl) return undefined;
  const url = (id: string | undefined, type: string, tag: string | undefined) =>
    id && tag ? `${jellyfinUrl}/Items/${id}/Images/${type}?maxWidth=${Math.round(width)}&quality=90&tag=${tag}` : undefined;
  const own = item.ImageTags ?? {};
  const backdrop = () =>
    url(item.Id, 'Backdrop', item.BackdropImageTags?.[0]) ?? url(item.ParentBackdropItemId, 'Backdrop', item.ParentBackdropImageTags?.[0]);
  switch (kind) {
    case 'poster':
      return url(item.Id, 'Primary', own.Primary) ?? url(item.SeriesId, 'Primary', item.SeriesPrimaryImageTag);
    case 'backdrop':
      return backdrop();
    case 'thumb':
      return (
        (item.Type === 'Episode' ? url(item.Id, 'Primary', own.Primary) : undefined) ??
        url(item.Id, 'Thumb', own.Thumb) ??
        url(item.ParentThumbItemId, 'Thumb', item.ParentThumbImageTag) ??
        backdrop()
      );
    case 'logo':
      return url(item.Id, 'Logo', own.Logo) ?? url(item.ParentLogoItemId, 'Logo', item.ParentLogoImageTag);
  }
}

// ---------- Video playback ----------
// POST /Items/{id}/PlaybackInfo with a DeviceProfile in the body (PlaybackInfoDto, 10.9–12.2). Jellyfin
// answers each MediaSource with SupportsDirectPlay (play the file as is) or a TranscodingUrl (HLS:
// /videos/{id}/master.m3u8?…, relative to the server, token already in it: api_key= on 10.9/10.10,
// ApiKey= on 10.11+, each accepted by the version that writes it). Jellyfin never offers "direct
// stream" over HTTP (MediaInfoHelper: "direct-stream http streaming is currently broken"), so a
// remux also comes back as an HLS TranscodingUrl.

interface ProfileCondition {
  Condition: 'Equals' | 'NotEquals' | 'LessThanEqual' | 'GreaterThanEqual' | 'EqualsAny';
  Property: string;
  Value: string;
  IsRequired: boolean;
}

export interface DeviceProfile {
  Name: string;
  MaxStreamingBitrate: number;
  MaxStaticBitrate: number;
  MusicStreamingTranscodingBitrate: number;
  DirectPlayProfiles: { Container: string; Type: 'Video' | 'Audio'; VideoCodec?: string; AudioCodec?: string }[];
  TranscodingProfiles: {
    Container: string;
    Type: 'Video' | 'Audio';
    VideoCodec: string;
    AudioCodec: string;
    Protocol: 'hls' | 'http';
    Context: 'Streaming' | 'Static';
    MaxAudioChannels?: string;
    MinSegments?: number;
    BreakOnNonKeyFrames?: boolean;
    EnableSubtitlesInManifest?: boolean;
    Conditions?: ProfileCondition[];
  }[];
  ContainerProfiles: never[];
  CodecProfiles: { Type: 'Video' | 'VideoAudio' | 'Audio'; Codec?: string; Container?: string; Conditions: ProfileCondition[] }[];
  SubtitleProfiles: { Format: string; Method: 'Encode' | 'Embed' | 'External' | 'Hls' | 'Drop'; Container?: string }[];
}

/**
 * Generous on purpose: the server can cap each user's bitrate, and Jellyfin uses
 * the lower of the two (MediaInfoHelper.GetMaxBitrate), so the phone never asks for less than allowed.
 */
const VIDEO_MAX_BITRATE = 20_000_000;

/** Audio codecs the phone plays inside a file as they are (Jellyfin's codec names). */
const directAudioCodecs = (os: string) => (os === 'ios' ? ['aac', 'ac3', 'eac3', 'alac', 'mp3', 'flac'] : ['aac', 'mp3', 'opus', 'vorbis', 'flac']);

/** What the phone's player (expo-video: AVPlayer on iOS, ExoPlayer on Android) plays, for PlaybackInfo. */
export function deviceProfile(os: string = Platform.OS): DeviceProfile {
  const ios = os === 'ios';
  const cond = (Property: string, Condition: ProfileCondition['Condition'], Value: string, IsRequired = false): ProfileCondition => ({
    Condition,
    Property,
    Value,
    IsRequired,
  });
  const max1080 = [cond('Width', 'LessThanEqual', '1920'), cond('Height', 'LessThanEqual', '1080')];
  const directAudio = directAudioCodecs(os).join(',');
  return {
    Name: `${APP_NAME} ${ios ? 'iOS' : 'Android'}`,
    MaxStreamingBitrate: VIDEO_MAX_BITRATE,
    MaxStaticBitrate: VIDEO_MAX_BITRATE,
    MusicStreamingTranscodingBitrate: 320_000,
    DirectPlayProfiles: ios
      ? [{ Container: 'mp4,m4v,mov', Type: 'Video', VideoCodec: 'h264,hevc', AudioCodec: directAudio }]
      : [
          { Container: 'mp4,m4v,mkv,mov', Type: 'Video', VideoCodec: 'h264,hevc,vp9', AudioCodec: directAudio },
          { Container: 'webm', Type: 'Video', VideoCodec: 'vp9', AudioCodec: 'opus,vorbis' },
        ],
    TranscodingProfiles: [
      {
        // iPhone: fMP4 (AVPlayer needs it for HEVC in HLS). Android: MPEG-TS, because Media3 rejects the
        // negative tfdt Jellyfin's fMP4 has whenever it converts the audio (same fault and fix as the TV
        // profile; see the note above the TV section).
        Container: ios ? 'mp4' : 'ts',
        Type: 'Video',
        // H.264 first: Jellyfin encodes to the first listed codec it is allowed to (EncodingHelper.
        // ShiftVideoCodecsIfNeeded), so a conversion is H.264 (DECISIONS 2026-12-25). HEVC stays listed so
        // an HEVC source is still copied when only the audio, the container or a subtitle stops direct play.
        // One case the profile can't cover: with the server's "Allow encoding in HEVC format" on, Jellyfin
        // adds an HEVC-encode variant to the master playlist of a copied HDR HEVC source
        // (DynamicHlsHelper.GetMasterPlaylistInternal), whatever this order says.
        VideoCodec: 'h264,hevc',
        // Android: AAC first (what Jellyfin converts to); an MP3 track is copied (TS HLS carries it).
        AudioCodec: ios ? 'aac,ac3,eac3' : 'aac,mp3',
        Protocol: 'hls',
        Context: 'Streaming',
        MaxAudioChannels: '6',
        MinSegments: 1,
        BreakOnNonKeyFrames: true,
        EnableSubtitlesInManifest: true,
        Conditions: max1080,
      },
    ],
    ContainerProfiles: [],
    CodecProfiles: [
      {
        Type: 'Video',
        Codec: 'h264',
        Conditions: [
          cond('VideoProfile', 'EqualsAny', 'high|main|baseline|constrained baseline'),
          cond('VideoBitDepth', 'LessThanEqual', '8'),
          ...max1080,
        ],
      },
      {
        Type: 'Video',
        Codec: 'hevc',
        Conditions: [
          cond('VideoProfile', 'EqualsAny', 'main|main 10'),
          cond('VideoBitDepth', 'LessThanEqual', '10'),
          ...max1080,
          // AVPlayer only plays HEVC tagged hvc1 (Apple's rule); hev1 files get remuxed/re-encoded.
          ...(ios ? [cond('VideoCodecTag', 'EqualsAny', 'hvc1|dvh1', true)] : []),
        ],
      },
      ...(ios ? [] : [{ Type: 'Video' as const, Codec: 'vp9', Conditions: max1080 }]),
    ],
    // Subtitles (StreamBuilder.GetSubtitleProfile, same in 10.9.11 and 12.2):
    // - Direct play: only Embed (the player reads the track from the file). Hls never applies, and
    //   External (a sidecar file) is left out because expo-video 58 can't load one (VideoSource has no
    //   subtitle field). A chosen track that matches nothing becomes Encode, which rules out direct play
    //   (SubtitleCodecNotSupported) and leads to an HLS remux with the video copied.
    // - HLS transcode: Embed is never used (CanConsiderEmbedSubtitle); text tracks go out as Hls (WebVTT
    //   playlists in the master, every text track listed while EnableSubtitlesInManifest is set,
    //   DynamicHlsHelper.AddSubtitles), picture tracks (PGS, DVD, DVB) as Encode = burned in, which means
    //   re-encoding the video (EncodingHelper.CanStreamCopyVideo).
    // - ASS/SSA: MediaStream.SupportsSubtitleConversionTo refuses "from ass/ssa", so with only a vtt
    //   Hls profile a chosen ASS track would be burned in (full video re-encode). The ass/ssa Hls
    //   profiles match without "conversion"; Jellyfin's subtitle playlist still serves them as WebVTT
    //   (SubtitleController stream.vtt → SubtitleEncoder writes WebVTT), with the video copied. Cost:
    //   ASS styling and positioning are lost (plain text at the bottom).
    SubtitleProfiles: [
      { Format: 'vtt', Method: 'Hls' },
      { Format: 'ass', Method: 'Hls' },
      { Format: 'ssa', Method: 'Hls' },
      ...(ios
        ? [{ Format: 'mov_text', Method: 'Embed' as const, Container: 'mp4,m4v,mov' }]
        : [
            // Media3 reads these from Matroska (MatroskaExtractor S_TEXT/UTF8, ASS, SSA, WEBVTT, S_HDMV/PGS,
            // S_VOBSUB, S_DVBSUB) and draws them (DefaultSubtitleParserFactory), ASS with basic styling.
            // Jellyfin's codec names: subrip, ass, ssa, webvtt, PGSSUB, DVDSUB, DVBSUB (ProbeResultNormalizer).
            ...['srt', 'subrip', 'ass', 'ssa', 'webvtt', 'vtt', 'pgssub', 'dvdsub', 'dvbsub'].map((Format) => ({ Format, Method: 'Embed' as const, Container: 'mkv' })),
            { Format: 'mov_text', Method: 'Embed' as const, Container: 'mp4,m4v,mov' },
            { Format: 'webvtt', Method: 'Embed' as const, Container: 'webm' },
          ]),
    ],
  };
}

// ---------- The TV app's player (Android TV / Google TV) ----------
// expo-video 58.0.14 on Android TV is Media3 1.9.1 ExoPlayer with DefaultRenderersFactory (MediaCodec
// decoders with decoder fallback, no FFmpeg/libdav1d/libass extensions) and the default audio sink, which
// passes AC3/E-AC3/DTS(-HD)/TrueHD to HDMI only when the TV or receiver says it takes them. Checked against
// Jellyfin 12.2 (ca0f16e) StreamBuilder: GetSubtitleProfile, IsSubtitleEmbedSupported (no embedded subtitles
// in a ts/mp4 transcode), _supportedHlsAudioCodecsTs (aac, ac3, eac3, mp3 may be copied into MPEG-TS HLS),
// IsBitrateLimitExceeded (unknown bitrate counts as 40 Mbps), VideoRangeType names (Jellyfin.Data.Enums.
// VideoRangeType). Compared with Jellyfin's own Android TV app (util/profile/deviceProfile.kt, master
// 2026-12-09: its first video transcoding profile is HLS in TS with aac/ac3/eac3/mp3), which asks the device
// at run time; this one is static until a native capability check exists (TV-APP.md Phase 2), so it is
// deliberately narrower.
//
// Why TS and not fMP4 (Shield logcat 2026-12-10, "Top bit not zero: -2048"): Jellyfin 12.2 writes fMP4 HLS
// with -copyts -avoid_negative_ts disabled and movflags=+frag_discont (DynamicHlsController.
// GetCommandLineArguments). A converted audio track starts at minus the encoder's delay (libfdk_aac: 2048
// samples), and ffmpeg's mov muxer (delay_moov, so edit lists on; frag_discont sets start_dts = dts - pts = 0)
// writes that first DTS into the audio fragment's tfdt as a negative 64-bit value. Media3 1.9.1
// FragmentedMp4Extractor.parseTfdt reads version-1 tfdt with readUnsignedLongToLong and throws, so every
// fMP4 stream whose audio Jellyfin converts fails at its first segment. MPEG-TS has no such field (the TS
// muxer adds its own offset to every timestamp).

/** A player other than this phone's: its profile and the audio codecs it switches to by itself in direct play. */
export interface PlaybackTarget {
  profile: DeviceProfile;
  directAudioCodecs: string[];
}

export interface TvProfileOptions {
  /** "My TV or receiver plays Dolby/DTS" (TV-APP.md §6): AC3, E-AC3, DTS (incl. DTS-HD/DTS:X) and TrueHD (incl. Atmos) go out as is. */
  passthrough: boolean;
  /** AV1 direct play. Off by default: no Shield and not every Google TV device decodes AV1 in hardware. */
  av1?: boolean;
  /** HDR10/HLG/HDR10+ direct play. Default on; off for a TV that can't show HDR (no tone mapping on the device). */
  hdr?: boolean;
  /** Pure Dolby Vision (profile 5) direct play: 2019 Shields and Dolby Vision Google TV devices only. Default off. */
  dolbyVision?: boolean;
  /** Widest picture played as is (default 3840; 1920 for an HD-only device). */
  maxWidth?: number;
}

/**
 * At home the TV may play anything the network carries; Jellyfin's per-user "Internet streaming bitrate
 * limit" still applies away from home (MediaInfoHelper takes the lower). Above 40 Mbps so a file Jellyfin
 * hasn't measured isn't converted for its unknown bitrate (StreamBuilder.IsBitrateLimitExceeded).
 */
const TV_MAX_BITRATE = 120_000_000;
/** Bitstreamed to the receiver (Jellyfin's codec names; "dca" is ffmpeg's old name for DTS). */
const TV_PASSTHROUGH_AUDIO = ['ac3', 'eac3', 'dts', 'dca', 'truehd'];
/** Decoded by Android itself on any TV device (MediaCodec / Media3's built-in decoders). */
const tvAudioCodecs = (passthrough: boolean) => ['aac', 'mp3', 'opus', 'vorbis', 'flac', 'pcm_s16le', 'pcm_s24le', ...(passthrough ? TV_PASSTHROUGH_AUDIO : [])];

/**
 * What the TV app's player plays, for PlaybackInfo. Direct play: MKV/MP4/MOV/TS with H.264 (8-bit, up to
 * level 5.2), HEVC Main/Main 10, VP9, optionally AV1; WebM with VP9/AV1. Audio passthrough only with
 * `passthrough`; without it Jellyfin converts just the audio to AAC (video copied). Anything else goes
 * to Jellyfin's HLS in MPEG-TS: H.264 or HEVC video copied when it can be, otherwise converted to H.264
 * (never to HEVC, whatever Jellyfin's "Allow encoding in HEVC format" says: Jellyfin encodes to the first
 * listed codec it is allowed to, EncodingHelper.ShiftVideoCodecsIfNeeded). Audio copied when it is AAC or
 * MP3 (plus AC3/E-AC3 with `passthrough`), otherwise converted to AAC. DTS and TrueHD can't go in TS
 * (StreamBuilder._supportedHlsAudioCodecsTs), so in a conversion they become AAC even with `passthrough`;
 * direct play still bitstreams them.
 *
 * Subtitles in direct play (Media3 MatroskaExtractor + its built-in parsers, drawn by expo-video's
 * PlayerView): SRT, WebVTT, ASS/SSA (basic styling only: no fonts, karaoke or effects), PGS, DVD (VobSub)
 * and DVB picture subtitles all render from the file, so none of them stops direct play. A separate .srt/.ass
 * file next to the video can't be loaded by expo-video, so choosing one moves to HLS (video copied, the
 * subtitle as WebVTT). In HLS: text subtitles as WebVTT (ASS loses its styling), picture subtitles are
 * burned in (a full video re-encode; Jellyfin can't put them in a ts/mp4 transcode).
 */
export function tvDeviceProfile(opts: TvProfileOptions): DeviceProfile {
  const cond = (Property: string, Condition: ProfileCondition['Condition'], Value: string, IsRequired = false): ProfileCondition => ({ Condition, Property, Value, IsRequired });
  const maxW = opts.maxWidth ?? 3840;
  const size = [cond('Width', 'LessThanEqual', String(maxW)), cond('Height', 'LessThanEqual', String(Math.round((maxW * 9) / 16)))];
  const hdr = opts.hdr !== false;
  // HDR10, HLG and HDR10+ need an HDR screen. Dolby Vision with a fallback layer plays as that layer on a
  // device without Dolby Vision (Media3 falls back to the HEVC decoder). Never profile 7 (DOVIWithEL, disc
  // rips: needs a device test first, TV-APP.md §6) or DOVIInvalid; Jellyfin converts those.
  const ranges = ['SDR', 'DOVIWithSDR', ...(hdr ? ['HDR10', 'HLG', 'HDR10Plus', 'DOVIWithHDR10', 'DOVIWithHLG', 'DOVIWithHDR10Plus'] : []), ...(hdr && opts.dolbyVision ? ['DOVI'] : [])];
  const audio = tvAudioCodecs(opts.passthrough).join(',');
  return {
    Name: `${APP_NAME} Android TV`,
    MaxStreamingBitrate: TV_MAX_BITRATE,
    MaxStaticBitrate: TV_MAX_BITRATE,
    MusicStreamingTranscodingBitrate: 320_000,
    DirectPlayProfiles: [
      { Container: 'mkv,mp4,m4v,mov,ts,mpegts', Type: 'Video', VideoCodec: ['h264', 'hevc', 'vp9', ...(opts.av1 ? ['av1'] : [])].join(','), AudioCodec: audio },
      { Container: 'webm', Type: 'Video', VideoCodec: opts.av1 ? 'vp9,av1' : 'vp9', AudioCodec: 'opus,vorbis' },
    ],
    TranscodingProfiles: [
      {
        // MPEG-TS, not fMP4: Media3 rejects the negative tfdt Jellyfin's fMP4 has whenever it converts the
        // audio (see the note above this section).
        Container: 'ts',
        Type: 'Video',
        // H.264 first: what Jellyfin converts to. HEVC only so an HEVC source can be copied (e.g. when only
        // the audio or a sidecar subtitle stops direct play); never encoded to, since the owner's Intel Arc
        // (hevc_qsv) produced HEVC HLS that neither Jellyfin's Android TV app nor this one played.
        VideoCodec: 'h264,hevc',
        // AAC first: what Jellyfin converts to. With passthrough, AC3 and E-AC3 tracks are copied (the only
        // Dolby codecs 12.2 allows in TS HLS; DTS and TrueHD become AAC).
        AudioCodec: opts.passthrough ? 'aac,mp3,ac3,eac3' : 'aac,mp3',
        Protocol: 'hls',
        Context: 'Streaming',
        // 8 so a copied 7.1 E-AC3 track isn't refused; a conversion to AAC with libfdk_aac stays at most 5.1
        // (EncodingHelper._audioTranscodeChannelLookup).
        MaxAudioChannels: opts.passthrough ? '8' : '6',
        MinSegments: 1,
        BreakOnNonKeyFrames: true,
        EnableSubtitlesInManifest: true,
        Conditions: size,
      },
    ],
    ContainerProfiles: [],
    CodecProfiles: [
      { Type: 'Video', Codec: 'h264', Conditions: [cond('VideoProfile', 'EqualsAny', 'high|main|baseline|constrained baseline'), cond('VideoBitDepth', 'LessThanEqual', '8'), cond('VideoLevel', 'LessThanEqual', '52'), ...size] },
      { Type: 'Video', Codec: 'hevc', Conditions: [cond('VideoProfile', 'EqualsAny', 'main|main 10'), cond('VideoBitDepth', 'LessThanEqual', '10'), cond('VideoRangeType', 'EqualsAny', ranges.join('|')), ...size] },
      { Type: 'Video', Codec: 'vp9', Conditions: size },
      ...(opts.av1
        ? [{ Type: 'Video' as const, Codec: 'av1', Conditions: [cond('VideoProfile', 'EqualsAny', 'main'), cond('VideoBitDepth', 'LessThanEqual', '10'), cond('VideoRangeType', 'EqualsAny', ranges.filter((r) => !r.startsWith('DOVI')).join('|')), ...size] }]
        : []),
      { Type: 'VideoAudio', Conditions: [cond('AudioChannels', 'LessThanEqual', '8')] },
    ],
    SubtitleProfiles: [
      // HLS (StreamBuilder.GetExternalSubtitleProfile): the ass/ssa entries keep Jellyfin from burning ASS
      // in (SupportsSubtitleConversionTo refuses "from ass"); it still serves them as WebVTT. SRT converts to vtt.
      { Format: 'vtt', Method: 'Hls' },
      { Format: 'ass', Method: 'Hls' },
      { Format: 'ssa', Method: 'Hls' },
      // Direct play: read from the file by Media3 (same list as the Android phone).
      ...['srt', 'subrip', 'ass', 'ssa', 'webvtt', 'vtt', 'pgssub', 'dvdsub', 'dvbsub'].map((Format) => ({ Format, Method: 'Embed' as const, Container: 'mkv' })),
      { Format: 'mov_text', Method: 'Embed' as const, Container: 'mp4,m4v,mov' },
      { Format: 'webvtt', Method: 'Embed' as const, Container: 'webm' },
      { Format: 'dvbsub', Method: 'Embed' as const, Container: 'ts,mpegts' },
    ],
  };
}

/** The TV app's PlaybackTarget for useVideoPlayback. */
export function tvPlaybackTarget(opts: TvProfileOptions): PlaybackTarget {
  return { profile: tvDeviceProfile(opts), directAudioCodecs: tvAudioCodecs(opts.passthrough) };
}

/** The MediaStream fields read from a PlaybackInfo answer. */
interface MediaStreamDto {
  Type: 'Video' | 'Audio' | 'Subtitle' | string;
  Index: number;
  Codec?: string;
  Language?: string;
  Title?: string;
  DisplayTitle?: string;
  IsDefault?: boolean;
  IsForced?: boolean;
  IsHearingImpaired?: boolean;
  IsExternal?: boolean;
  IsTextSubtitleStream?: boolean;
  /** Audio: 2, 6… and "stereo", "5.1(side)"… */
  Channels?: number;
  /** bits/s, when the file or ffprobe says (for the remux size estimate). */
  BitRate?: number;
  ChannelLayout?: string;
  /** Subtitles only, set for this device profile and play method. */
  DeliveryMethod?: 'Encode' | 'Embed' | 'External' | 'Hls' | 'Drop';
  DeliveryUrl?: string;
  /** Video only (for the download check against the phone profile). */
  Width?: number;
  Height?: number;
  /** "High", "Main 10". */
  Profile?: string;
  BitDepth?: number;
  /** "avc1", "hvc1", "hev1". */
  CodecTag?: string;
  Level?: number;
  VideoRangeType?: string;
  /** Video: ffprobe's field order isn't progressive (ProbeResultNormalizer). */
  IsInterlaced?: boolean;
}

interface MediaSourceDto {
  Id: string;
  Container?: string;
  /** The file on the server; its extension is the downloaded file's. */
  Path?: string;
  /** 'File' for a file on the server's disk; 'Http' etc. for .strm and remote sources. */
  Protocol?: string;
  IsRemote?: boolean;
  /** 'VideoFile', 'Iso', 'Dvd', 'BluRay'. */
  VideoType?: string;
  /** The file's size in bytes (from the last library scan). */
  Size?: number;
  /** Total bitrate, bits/s. */
  Bitrate?: number;
  RunTimeTicks?: number;
  SupportsDirectPlay?: boolean;
  SupportsTranscoding?: boolean;
  TranscodingUrl?: string;
  TranscodingSubProtocol?: 'hls' | 'http';
  TranscodingContainer?: string;
  DefaultAudioStreamIndex?: number;
  DefaultSubtitleStreamIndex?: number;
  MediaStreams?: MediaStreamDto[];
  TranscodeReasons?: string[];
}

interface PlaybackInfoResponse {
  MediaSources?: MediaSourceDto[];
  PlaySessionId?: string;
  /** NotAllowed, NoCompatibleStream or RateLimitExceeded. */
  ErrorCode?: string;
}

export interface VideoTrack {
  /** Jellyfin's stream index; pass it back as audioStreamIndex / subtitleStreamIndex. */
  index: number;
  /** Jellyfin's DisplayTitle ("English - ASS - Default", "Signs & Songs - English - ASS"). In HLS it is also the subtitle rendition's NAME. */
  label: string;
  /** The track's own title in the file (Matroska track name), if any. */
  title?: string;
  /** As Jellyfin stores it, usually ISO 639-2 ("jpn", "eng"); undefined when the file doesn't say. */
  language?: string;
  codec?: string;
  /** The file marks it as the default track. */
  isDefault: boolean;
  /** Jellyfin picked it for this URL. */
  isSelected: boolean;
  isForced: boolean;
  /** Audio only. */
  channels?: number;
  /** Audio only, made short: "Stereo", "5.1", "7.1". */
  channelLayout?: string;
  /**
   * Audio only: the phone can decode this codec as it is, so in direct play it can switch to it by
   * itself (availableAudioTracks); otherwise switching needs a reload (Jellyfin converts the audio).
   */
  directPlayable?: boolean;
}

export interface SubtitleTrack extends VideoTrack {
  isHearingImpaired: boolean;
  isExternal: boolean;
  /** full: normal dialogue subtitles; signs: forced / "Signs & Songs"; sdh: for the deaf and hard of hearing. */
  kind: 'full' | 'signs' | 'sdh';
  /** What Jellyfin would do with it for this URL: Embed (in the file), Hls (WebVTT in the HLS), Encode (burn in). */
  deliveryMethod?: 'Encode' | 'Embed' | 'External' | 'Hls' | 'Drop';
  /**
   * The player already has this track (inside the file, or in Jellyfin's HLS as WebVTT): switch to it
   * in the player (matchNativeTrack). False: reload with this subtitleStreamIndex (switchTracks).
   */
  deliveredInStream: boolean;
  /** A picture track (PGS, DVD, DVB) the phone can't draw here: choosing it means Jellyfin burns it in and re-encodes the video. */
  needsBurnIn: boolean;
}

export interface VideoPlayback {
  url: string;
  isHls: boolean;
  playSessionId: string;
  mediaSourceId: string;
  playMethod: 'DirectPlay' | 'Transcode';
  audioTracks: VideoTrack[];
  subtitleTracks: SubtitleTrack[];
  /** The audio and subtitle tracks Jellyfin picked (or kept) for this URL; subtitle -1 = off. */
  audioStreamIndex?: number;
  subtitleStreamIndex?: number;
  durationSeconds: number;
  /**
   * Where in the item the stream's time 0 sits. Always 0 with Jellyfin: the file and the HLS playlist
   * both cover the whole item (StreamInfo.ToUrl leaves StartTimeTicks out of HLS URLs), so seek to
   * requestedStartSeconds once loaded, and player.currentTime is the real position.
   */
  startSeconds: number;
  /** The resume point asked for (opts.startSeconds). */
  requestedStartSeconds: number;
  /** Why Jellyfin transcodes (e.g. ContainerNotSupported, AudioCodecNotSupported), for diagnostics. */
  transcodeReasons?: string[];
  /** HLS only: the segment container Jellyfin writes ('mp4' = fMP4, 'ts' = MPEG-TS). */
  transcodingContainer?: string;
}

export class PlaybackError extends Error {
  constructor(public code: string) {
    super(`Jellyfin can't play this: ${code}`);
  }
}

const TEXT_SUBS = ['srt', 'subrip', 'ass', 'ssa', 'vtt', 'webvtt', 'mov_text', 'ttml', 'sub', 'smi', 'microdvd'];

/**
 * Asks Jellyfin how this phone should play an item. Pass audioStreamIndex/subtitleStreamIndex to switch
 * tracks (subtitle -1 = off), then load the new URL; when switching mid-play on a transcode, call
 * stopTranscode(old playSessionId) so the old job stops. `streamBaseUrl` serves the media from another
 * address for the same server (e.g. a direct hostname for video); default: the signed-in URL.
 */
export async function playbackInfo(
  itemId: string,
  opts: {
    startSeconds?: number;
    audioStreamIndex?: number;
    subtitleStreamIndex?: number;
    mediaSourceId?: string;
    streamBaseUrl?: string;
    /** false: never play the file as is (to switch to an audio track the phone can't switch to by itself). */
    allowDirectPlay?: boolean;
    /** Another player's profile (casting); default: this phone's. */
    profile?: DeviceProfile;
    /** false: re-encode the video even when it could be copied (AllowVideoStreamCopy). */
    allowVideoCopy?: boolean;
    /** Audio codecs `profile`'s player switches to by itself in direct play (VideoTrack.directPlayable); default: this phone's. */
    directAudioCodecs?: string[];
  } = {},
): Promise<VideoPlayback> {
  const { jellyfinUrl, userId, token, deviceId } = currentSession();
  const startSeconds = Math.max(0, opts.startSeconds ?? 0);
  // Jellyfin only applies the stream indexes to the media source named here (MediaInfoHelper
  // compares it, ignoring case, with MediaSource.Id: the item id without dashes for a plain file).
  const picksTracks = opts.audioStreamIndex !== undefined || opts.subtitleStreamIndex !== undefined;
  const mediaSourceId = opts.mediaSourceId ?? (picksTracks ? normId(itemId) : undefined);
  const res = await call<PlaybackInfoResponse>(`/Items/${itemId}/PlaybackInfo`, {
    method: 'POST',
    body: {
      UserId: userId,
      // The profile's own cap (the phone's and the cast profile's are both VIDEO_MAX_BITRATE; the TV's is higher).
      MaxStreamingBitrate: opts.profile?.MaxStreamingBitrate ?? VIDEO_MAX_BITRATE,
      StartTimeTicks: Math.round(startSeconds * TICKS_PER_SECOND),
      AudioStreamIndex: opts.audioStreamIndex,
      SubtitleStreamIndex: opts.subtitleStreamIndex,
      MediaSourceId: mediaSourceId,
      DeviceProfile: opts.profile ?? deviceProfile(Platform.OS),
      EnableDirectPlay: opts.allowDirectPlay !== false,
      EnableDirectStream: opts.allowDirectPlay !== false,
      EnableTranscoding: true,
      AllowVideoStreamCopy: opts.allowVideoCopy !== false,
      AllowAudioStreamCopy: true,
      AutoOpenLiveStream: false,
    },
  });
  if (res.ErrorCode) throw new PlaybackError(res.ErrorCode);
  const sources = res.MediaSources ?? [];
  const source = (mediaSourceId && sources.find((s) => normId(s.Id) === normId(mediaSourceId))) || sources[0];
  if (!source || !res.PlaySessionId) throw new PlaybackError('NoCompatibleStream');
  const base = (opts.streamBaseUrl ? normalizeUrl(opts.streamBaseUrl) : jellyfinUrl).replace(/\/+$/, '');
  const playSessionId = res.PlaySessionId;

  let url: string;
  let playMethod: VideoPlayback['playMethod'];
  if (source.SupportsDirectPlay) {
    // The original file, Range requests and all. The extension helps AVPlayer pick a parser
    // (same URL shape as jellyfin-web: Videos/{id}/stream.{container}?Static=true).
    const container = source.Container?.split(',')[0];
    const qs = new URLSearchParams({ static: 'true', MediaSourceId: source.Id, PlaySessionId: playSessionId, DeviceId: deviceId, ApiKey: token });
    url = `${base}/Videos/${itemId}/stream${container && /^[a-z0-9]+$/i.test(container) ? `.${container}` : ''}?${qs}`;
    playMethod = 'DirectPlay';
  } else if (source.TranscodingUrl) {
    url = /^https?:\/\//i.test(source.TranscodingUrl) ? source.TranscodingUrl : `${base}${source.TranscodingUrl}`;
    if (!/[?&](ApiKey|api_key)=/i.test(url)) url += `${url.includes('?') ? '&' : '?'}ApiKey=${encodeURIComponent(token)}`;
    playMethod = 'Transcode';
  } else {
    // The user may not transcode (dashboard: "Allow video playback that requires transcoding" off).
    throw new PlaybackError('NoCompatibleStream');
  }

  const streams = source.MediaStreams ?? [];
  const label = (s: MediaStreamDto) => s.DisplayTitle || s.Title || s.Language || `Track ${s.Index}`;
  // Without AudioStreamIndex/SubtitleStreamIndex in the request, these are the person's own Jellyfin
  // settings (checked in the 12.2 source; same in 10.9-10.11): MediaSourceManager.
  // SetDefaultAudioAndSubtitleStreamIndices runs for the requesting user (UserId / the token's user), first
  // a choice Jellyfin remembered for this item (RememberAudioSelections), else MediaStreamSelector: tracks
  // in the preferred audio language first, but with "Play default audio track regardless of language"
  // (PlayDefaultAudioTrack, on for new users) the file's default track wins over the language; subtitles
  // by SubtitleLanguagePreference + SubtitleMode. StreamBuilder only re-picks among tracks of that same
  // language/default flag, and MediaInfoHelper writes back the track the URL carries
  // (DefaultAudioStreamIndex = StreamInfo.AudioStreamIndex; the HLS maps only that one). Jellyfin's own
  // web and Android TV apps play this same index, so the app never second-guesses it.
  const subtitleStreamIndex = source.DefaultSubtitleStreamIndex ?? undefined;
  const audioCodecs = opts.directAudioCodecs ?? directAudioCodecs(Platform.OS);
  const selectedSub = streams.find((s) => s.Type === 'Subtitle' && s.Index === subtitleStreamIndex);
  // While a track is burned in, the HLS master lists no subtitles at all (DynamicHlsHelper: "If we're
  // burning in subtitles then don't add additional subs to the manifest").
  const burningIn = playMethod === 'Transcode' && selectedSub?.DeliveryMethod === 'Encode';
  const common = (s: MediaStreamDto) => ({
    index: s.Index,
    label: label(s),
    title: s.Title || undefined,
    language: s.Language || undefined,
    codec: s.Codec?.toLowerCase() || undefined,
    isDefault: !!s.IsDefault,
    isForced: !!s.IsForced,
  });
  return {
    url,
    isHls: source.TranscodingSubProtocol === 'hls' || /\.m3u8(\?|$)/i.test(url),
    playSessionId,
    mediaSourceId: source.Id,
    playMethod,
    audioTracks: streams
      .filter((s) => s.Type === 'Audio')
      .map((s) => ({
        ...common(s),
        isSelected: s.Index === source.DefaultAudioStreamIndex,
        channels: s.Channels ?? undefined,
        channelLayout: shortLayout(s.ChannelLayout, s.Channels),
        directPlayable: audioCodecs.includes((s.Codec ?? '').toLowerCase()),
      })),
    subtitleTracks: streams
      .filter((s) => s.Type === 'Subtitle')
      .map((s) => {
        const text = s.IsTextSubtitleStream ?? TEXT_SUBS.includes((s.Codec ?? '').toLowerCase());
        const selected = s.Index === subtitleStreamIndex;
        const inStream = s.DeliveryMethod === 'Embed' || (s.DeliveryMethod === 'Hls' && !burningIn) || (selected && burningIn);
        const base = common(s);
        return {
          ...base,
          isSelected: selected,
          isHearingImpaired: !!s.IsHearingImpaired,
          isExternal: !!s.IsExternal,
          kind: subtitleKind({ ...base, isHearingImpaired: !!s.IsHearingImpaired }),
          deliveryMethod: s.DeliveryMethod,
          deliveredInStream: inStream,
          needsBurnIn: !text && s.DeliveryMethod !== 'Embed',
        };
      }),
    audioStreamIndex: source.DefaultAudioStreamIndex ?? undefined,
    subtitleStreamIndex,
    durationSeconds: ticksToSeconds(source.RunTimeTicks),
    startSeconds: 0,
    requestedStartSeconds: startSeconds,
    transcodeReasons: source.TranscodeReasons?.length ? source.TranscodeReasons : undefined,
    transcodingContainer: playMethod === 'Transcode' ? source.TranscodingContainer?.toLowerCase() : undefined,
  };
}

/** Stops a transcode job early (DELETE /Videos/ActiveEncodings). Never throws. Reporting "stopped" also ends it. */
export function stopTranscode(playSessionId: string) {
  const { deviceId } = currentSession();
  return call<unknown>('/Videos/ActiveEncodings', { method: 'DELETE', params: { deviceId, playSessionId } }).catch(() => undefined);
}

// ---------- Choosing audio and subtitle tracks ----------

function shortLayout(layout?: string, channels?: number): string | undefined {
  const l = (layout ?? '').toLowerCase();
  if (l.startsWith('mono') || channels === 1) return 'Mono';
  if (l.startsWith('stereo') || l === '2.0' || channels === 2) return 'Stereo';
  const m = /^(\d\.\d)/.exec(l);
  if (m) return m[1];
  return channels && channels > 2 ? `${channels - 1}.1` : undefined;
}

const SIGNS = /\bsigns?\b|\bsongs?\b|s\s*&\s*s|\bforced\b|\bkaraoke\b|\blyrics\b/i;
const SDH = /\bsdh\b|hearing|\bcc\b|closed caption/i;

function subtitleKind(t: { title?: string; label: string; isForced: boolean; isHearingImpaired: boolean }): SubtitleTrack['kind'] {
  const text = `${t.title ?? ''} ${t.label}`;
  if (t.isForced || SIGNS.test(t.title ?? '') || (!t.title && SIGNS.test(t.label))) return 'signs';
  if (t.isHearingImpaired || SDH.test(text)) return 'sdh';
  return 'full';
}

// ISO 639-2 (B and T) → 639-1 for the languages likely in a home library. Jellyfin stores what the file
// says (usually 639-2: "jpn"); iOS reports the HLS/Matroska tag as AVFoundation reads it, Android
// (Media3) normalises to 639-1 where it can. Comparing on 639-1 makes them meet.
const ISO2TO1: Record<string, string> = {
  eng: 'en', jpn: 'ja', spa: 'es', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de', ita: 'it', por: 'pt', rus: 'ru',
  chi: 'zh', zho: 'zh', kor: 'ko', dut: 'nl', nld: 'nl', swe: 'sv', nor: 'no', nob: 'nb', nno: 'nn', dan: 'da',
  fin: 'fi', pol: 'pl', cze: 'cs', ces: 'cs', hun: 'hu', gre: 'el', ell: 'el', tur: 'tr', ara: 'ar', heb: 'he',
  hin: 'hi', tha: 'th', vie: 'vi', ind: 'id', may: 'ms', msa: 'ms', ukr: 'uk', rum: 'ro', ron: 'ro', bul: 'bg',
  hrv: 'hr', srp: 'sr', slo: 'sk', slk: 'sk', slv: 'sl', cat: 'ca', ice: 'is', isl: 'is', fil: 'tl', tgl: 'tl',
  per: 'fa', fas: 'fa', baq: 'eu', eus: 'eu', glg: 'gl', lit: 'lt', lav: 'lv', est: 'et',
};

/** "eng", "en", "en-US", "English"-less codes → "en"; undefined / "und" / "unknown" → undefined. */
export function normalizeLanguage(code?: string | null): string | undefined {
  const c = (code ?? '').trim().toLowerCase().replace('_', '-').split('-')[0];
  if (!c || c === 'und' || c === 'unknown' || c === 'mis' || c === 'zxx') return undefined;
  return ISO2TO1[c] ?? c;
}

const sameLanguage = (a?: string | null, b?: string | null) => {
  const x = normalizeLanguage(a), y = normalizeLanguage(b);
  return x === y; // both unknown counts as the same
};

export interface TrackPreference {
  /** ISO 639-1 or 639-2 ("ja", "jpn"). */
  audioLanguage?: string;
  /** ISO 639-1/2, or 'off'. */
  subtitleLanguage?: string | 'off';
  /** Default 'full'. */
  subtitleKind?: SubtitleTrack['kind'];
}

/**
 * The tracks to ask for, from a saved preference (per show or movie). Leaves a value undefined when
 * the preference doesn't decide it (keep Jellyfin's pick). Subtitles: -1 = off, also when a language
 * was asked for and the video has nothing in it. Among matching subtitles: the wanted kind first (full
 * falls back to SDH, then signs; SDH to full, then signs; signs only to signs), then text over picture
 * tracks (no burn-in), then what the player already has, then the file's default, then file order.
 */
export function pickTracks(playback: Pick<VideoPlayback, 'audioTracks' | 'subtitleTracks'>, pref: TrackPreference): { audioStreamIndex?: number; subtitleStreamIndex?: number } {
  const out: { audioStreamIndex?: number; subtitleStreamIndex?: number } = {};
  if (pref.audioLanguage) {
    const audio = playback.audioTracks.filter((a) => sameLanguage(a.language, pref.audioLanguage));
    const best = [...audio].sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || Number(b.directPlayable) - Number(a.directPlayable) || a.index - b.index)[0];
    if (best) out.audioStreamIndex = best.index;
  }
  if (pref.subtitleLanguage === 'off') out.subtitleStreamIndex = -1;
  else if (pref.subtitleLanguage) {
    const kind = pref.subtitleKind ?? 'full';
    const order: SubtitleTrack['kind'][] = kind === 'full' ? ['full', 'sdh', 'signs'] : kind === 'sdh' ? ['sdh', 'full', 'signs'] : ['signs'];
    const subs = playback.subtitleTracks.filter((t) => sameLanguage(t.language, pref.subtitleLanguage) && order.includes(t.kind));
    const best = [...subs].sort(
      (a, b) =>
        order.indexOf(a.kind) - order.indexOf(b.kind) ||
        Number(a.needsBurnIn) - Number(b.needsBurnIn) ||
        Number(b.deliveredInStream) - Number(a.deliveredInStream) ||
        Number(b.isDefault) - Number(a.isDefault) ||
        a.index - b.index,
    )[0];
    out.subtitleStreamIndex = best ? best.index : -1;
  }
  return out;
}

/** A track as expo-video lists it (availableSubtitleTracks / availableAudioTracks). */
export interface NativeTrack {
  language?: string | null;
  label?: string | null;
  name?: string | null;
}

/**
 * The expo-video track that is our track, or undefined. How each case names its tracks:
 * - HLS (Jellyfin's transcodes): NAME = DisplayTitle (our label) and LANGUAGE = Jellyfin's language,
 *   or "Unknown" (DynamicHlsHelper.AddSubtitles); text tracks only, in stream order.
 * - Matroska on Android: name = the track's own title (our title), language from the file
 *   (MatroskaExtractor; Media3 normalises it), and Matroska says "eng" when the file says nothing.
 * - MP4 on iOS: label = the language's display name, name = the track title if any.
 * expo-video skips subtitle tracks with no language on both platforms (Tracks.swift, Tracks.kt).
 * Matching: name or label equal to our label/title, else the only track in that language, else the
 * same position among same-language tracks (pass `all` = our tracks the player has, in index order).
 */
export function matchNativeTrack<T extends NativeTrack>(track: VideoTrack, native: T[], all?: VideoTrack[]): T | undefined {
  // A subtitle the player doesn't have (burn-in, external file in direct play) has no native twin.
  if ('deliveredInStream' in track && !(track as SubtitleTrack).deliveredInStream) return undefined;
  const inStream = all?.filter((t) => !('deliveredInStream' in t) || (t as SubtitleTrack).deliveredInStream);
  // A name only counts when it's unique: remuxes keep every track (two "English" are common) and MP4 drops titles.
  const byName = native.filter((n) => [n.name, n.label].some((v) => v && (v === track.label || (track.title && v === track.title))));
  if (byName.length === 1) return byName[0];
  const lang = native.filter((n) => sameLanguage(n.language, track.language));
  if (lang.length === 1) return lang[0];
  if (lang.length > 1 && inStream) {
    const mine = inStream.filter((t) => sameLanguage(t.language, track.language)).sort((a, b) => a.index - b.index);
    const pos = mine.findIndex((t) => t.index === track.index);
    if (pos >= 0 && pos < lang.length) return lang[pos];
  }
  return lang[0];
}

/**
 * How to get from the current playback to these tracks: 'native' = set player.audioTrack /
 * player.subtitleTrack (or null for off) and keep playing; 'reload' = switchTracks() and load the new URL.
 */
export function switchPlan(playback: VideoPlayback, want: { audioStreamIndex?: number; subtitleStreamIndex?: number }): 'native' | 'reload' {
  if (want.audioStreamIndex !== undefined && want.audioStreamIndex !== playback.audioStreamIndex) {
    // Jellyfin's HLS carries only the chosen audio track; in a direct-played file the phone can switch
    // to tracks it can decode.
    const a = playback.audioTracks.find((t) => t.index === want.audioStreamIndex);
    if (playback.playMethod !== 'DirectPlay' || !a?.directPlayable) return 'reload';
  }
  if (want.subtitleStreamIndex !== undefined && want.subtitleStreamIndex !== playback.subtitleStreamIndex) {
    const current = playback.subtitleTracks.find((t) => t.index === playback.subtitleStreamIndex);
    const burnedIn = playback.playMethod === 'Transcode' && current?.deliveryMethod === 'Encode';
    if (burnedIn) return 'reload';
    if (want.subtitleStreamIndex >= 0 && !playback.subtitleTracks.find((t) => t.index === want.subtitleStreamIndex)?.deliveredInStream) return 'reload';
  }
  return 'native';
}

/**
 * Reloads with other tracks at a position (the switchPlan 'reload' case). Keeps whichever of the two
 * the caller doesn't change, names the media source (Jellyfin requires it with stream indexes), and
 * forbids direct play whenever the audio isn't the file's default track (otherwise Jellyfin answers
 * "play the file" again and the phone plays its default track; the HLS copies the video and converts
 * the audio only if the phone can't play it). Stops the old transcode. The new stream starts at 0 like
 * every Jellyfin stream (StreamInfo.ToUrl leaves StartTimeTicks out of HLS URLs), so load it and seek
 * to `positionSeconds` (= result.requestedStartSeconds). Then keep reporting progress with the new
 * playSessionId (progress pings the new transcode, TranscodeManager.OnPlaybackProgress); don't report
 * "start" again (OnPlaybackStart adds a play to PlayCount).
 */
export async function switchTracks(
  itemId: string,
  current: VideoPlayback,
  positionSeconds: number,
  want: { audioStreamIndex?: number; subtitleStreamIndex?: number },
  streamBaseUrl?: string,
  /** Another player than this phone's (the TV app); default: the phone's profile. */
  target?: PlaybackTarget,
): Promise<VideoPlayback> {
  const audioStreamIndex = want.audioStreamIndex ?? current.audioStreamIndex;
  const subtitleStreamIndex = want.subtitleStreamIndex ?? current.subtitleStreamIndex ?? -1;
  // A direct-played file plays its default audio track whatever index we send, so any other audio
  // track needs the HLS (this also keeps an earlier audio choice when only the subtitles change).
  const fileDefault = (current.audioTracks.find((a) => a.isDefault) ?? current.audioTracks[0])?.index;
  const otherAudio = audioStreamIndex !== undefined && fileDefault !== undefined && audioStreamIndex !== fileDefault;
  const next = await playbackInfo(itemId, {
    startSeconds: positionSeconds,
    audioStreamIndex,
    subtitleStreamIndex,
    mediaSourceId: current.mediaSourceId,
    streamBaseUrl,
    allowDirectPlay: !otherAudio,
    ...(target ? { profile: target.profile, directAudioCodecs: target.directAudioCodecs } : {}),
  });
  if (current.playMethod === 'Transcode' && current.playSessionId !== next.playSessionId) stopTranscode(current.playSessionId);
  return next;
}

// ---------- Casting (Google Cast, Default Media Receiver) ----------
// The receiver (Shield, Chromecast) fetches the stream, the subtitles and the artwork itself, from the
// URLs we hand it: no headers, no cookies, so the token rides in ApiKey= (accepted 10.9-12.2). Jellyfin
// answers cross-origin requests from any origin unless the admin restricted "CORS hosts"
// (CorsPolicyProvider: CorsHosts default ["*"] -> AllowAnyOrigin), which the receiver's HLS player and
// its WebVTT fetches need. Subtitle files (SubtitleController GetSubtitle) and images (ImageController
// GetItemImage) need no auth at all.

/**
 * What the Default Media Receiver plays, conservatively (it can't be asked; Jellyfin's own receiver asks
 * canDisplayType on the device, jellyfin-chromecast codecSupportHelper.ts). H.264 in MP4 or HLS;
 * HEVC only when the caller knows the device plays it (Shield, Chromecast with Google TV, Google TV
 * Streamer); AAC/MP3 audio, Dolby only when `ac3` (passthrough to the TV/receiver). Subtitles as
 * side-loaded WebVTT (External), including ASS/SSA (its own External profiles, or Jellyfin would burn
 * them in: MediaStream.SupportsSubtitleConversionTo refuses ASS); picture subtitles are burned in.
 * Anything that doesn't play directly is one progressive H.264/AAC MP4 file for Google's receiver, or
 * H.264/AAC HLS for our own (opts.transcode, castVideoMode). MP4 files that fit still play directly.
 */
export function castDeviceProfile(opts: { hevc?: boolean; ac3?: boolean; maxWidth?: number; transcode?: CastVideoMode } = {}): DeviceProfile {
  const cond = (Property: string, Condition: ProfileCondition['Condition'], Value: string, IsRequired = false): ProfileCondition => ({ Condition, Property, Value, IsRequired });
  const maxW = String(opts.maxWidth ?? 1920), maxH = String(Math.round(((opts.maxWidth ?? 1920) * 9) / 16));
  const size = [cond('Width', 'LessThanEqual', maxW), cond('Height', 'LessThanEqual', maxH)];
  const video = opts.hevc ? 'h264,hevc' : 'h264';
  const audio = ['aac', 'mp3', ...(opts.ac3 ? ['ac3', 'eac3'] : [])].join(',');
  return {
    Name: `${APP_NAME} Cast`,
    MaxStreamingBitrate: VIDEO_MAX_BITRATE,
    MaxStaticBitrate: VIDEO_MAX_BITRATE,
    MusicStreamingTranscodingBitrate: 320_000,
    DirectPlayProfiles: [{ Container: 'mp4,m4v', Type: 'Video', VideoCodec: video, AudioCodec: audio }],
    TranscodingProfiles: [
      opts.hevc
        ? { Container: 'mp4', Type: 'Video', VideoCodec: 'hevc,h264', AudioCodec: 'aac', Protocol: 'hls', Context: 'Streaming', MaxAudioChannels: '6', MinSegments: 1, BreakOnNonKeyFrames: true, Conditions: size }
        // One progressive MP4 file, not HLS: the Shield's Default Media Receiver dropped Jellyfin's HLS in
        // every form (TS and fMP4, http and https; owner's tests 2026-11-30) but plays MP4 files. Jellyfin
        // 12.2 (StreamInfo.ToUrl, EncodingHelper.GetProgressiveVideoFullCommandLine): /videos/{id}/stream.mp4
        // with StartTimeTicks, `-ss` before the input, `-f mp4 -movflags frag_keyframe+empty_moov+delay_moov`,
        // Accept-Ranges: none. So the file starts at the requested moment (CastPlayback.streamOffset) and
        // can't be seeked in: a seek on the TV loads a new one (CastPlayback.seekByReload).
        // With our own receiver (CAST_APP_ID) the default is HLS instead, played by Shaka, the way Jellyfin's
        // own Cast receiver gets converted video (H.264 + AAC; MPEG-TS pieces unless "hls-mp4"). Not yet
        // seen on a TV; the server's CAST_VIDEO setting switches between the three without a new build.
        // Stereo, as in Jellyfin's receiver profile (jellyfin-chromecast deviceprofileBuilder.ts: Google Cast
        // doesn't play 5.1 AAC). Files that play directly keep their own sound; whether 5.1 AAC in an MP4
        // is silent on a TV is for the device test.
        : opts.transcode === 'hls-ts' || opts.transcode === 'hls-mp4'
          ? { Container: opts.transcode === 'hls-mp4' ? 'mp4' : 'ts', Type: 'Video', VideoCodec: 'h264', AudioCodec: 'aac', Protocol: 'hls', Context: 'Streaming', MaxAudioChannels: '2', MinSegments: 1, BreakOnNonKeyFrames: false, Conditions: size }
          : { Container: 'mp4', Type: 'Video', VideoCodec: 'h264', AudioCodec: 'aac', Protocol: 'http', Context: 'Streaming', MaxAudioChannels: '6', Conditions: size },
    ],
    ContainerProfiles: [],
    CodecProfiles: [
      // Chromecast (2nd/3rd gen) decodes H.264 up to High@4.1 1080p; newer devices more.
      { Type: 'Video', Codec: 'h264', Conditions: [cond('VideoProfile', 'EqualsAny', 'high|main|baseline|constrained baseline'), cond('VideoBitDepth', 'LessThanEqual', '8'), cond('VideoLevel', 'LessThanEqual', '41'), ...size] },
      // Not pure Dolby Vision (profile 5): the receiver would show it in the wrong colours; Jellyfin converts it.
      ...(opts.hevc ? [{ Type: 'Video' as const, Codec: 'hevc', Conditions: [cond('VideoProfile', 'EqualsAny', 'main|main 10'), cond('VideoBitDepth', 'LessThanEqual', '10'), cond('VideoRangeType', 'EqualsAny', 'SDR|HDR10|HLG|DOVIWithHDR10|DOVIWithHLG|DOVIWithSDR|HDR10Plus'), ...size] }] : []),
    ],
    SubtitleProfiles: ['vtt', 'ass', 'ssa'].map((Format) => ({ Format, Method: 'External' as const })),
  };
}

/** How a video Jellyfin has to convert goes to a Cast device: one MP4 file, or HLS in MPEG-TS or fMP4 pieces. */
export type CastVideoMode = 'mp4' | 'hls-ts' | 'hls-mp4';

/**
 * The server's choice (CAST_VIDEO, /api/me) when it is one this build knows; else HLS for our own receiver
 * and one MP4 file for Google's Default Media Receiver, which dropped Jellyfin's HLS in every form.
 */
export async function castVideoMode(): Promise<CastVideoMode> {
  const set = await castVideo().catch(() => undefined);
  if (set === 'mp4' || set === 'hls-ts' || set === 'hls-mp4') return set;
  return CAST_APP_ID ? 'hls-ts' : 'mp4';
}

/**
 * Whether HEVC may be sent to a Cast TV at all. Off: every TV gets H.264, and Jellyfin converts HEVC
 * files to H.264 HLS (MPEG-TS, the same path H.264 MKVs already take). Owner's device test 2026-12-01
 * (Shield, Default Media Receiver, Jellyfin 12.2): H.264 cast fine, every HEVC episode failed to start.
 * With HEVC allowed, 12.2 copies the HEVC video into fMP4 HLS (DynamicHlsController.GetVideoArguments:
 * `-codec:v:0 copy -tag:v:0 hvc1`, SegmentContainer mp4); whether the Default Media Receiver's HLS
 * player (MPL, or Shaka since Google's 2026 switch; we can't set useShakaForHls on Google's receiver)
 * plays HEVC in fMP4 on a Shield can't be checked without the device, so it isn't relied on. Cost:
 * a GPU encode (the owner's Arc) for HEVC files while casting; nothing here is above 1080p.
 * Turn back on only after a device test proves HEVC fMP4 plays on the Default Media Receiver.
 */
export const CAST_HEVC = false;

/** A side-loaded subtitle for the cast load request (react-native-google-cast MediaTrack). */
export interface CastTextTrack {
  /** Cast track id: Jellyfin stream index + 1 (ids must be positive). Pass to setActiveTrackIds. */
  id: number;
  type: 'text';
  subtype: 'subtitles';
  name: string;
  /** BCP 47 ("en", "ja"), when known. */
  language?: string;
  contentId: string;
  contentType: 'text/vtt';
  /** Jellyfin's stream index. */
  streamIndex: number;
}

export interface CastPlayback {
  /** The phone was paused when the video moved to the TV: it loads there paused (set by the player, not by castPlaybackInfo). */
  startPaused?: boolean;
  url: string;
  contentType: 'application/x-mpegURL' | 'video/mp4';
  /** HLS only: tell the receiver the segment format (MediaInfo.hlsSegmentFormat / hlsVideoSegmentFormat). */
  hlsSegmentFormat?: 'FMP4' | 'TS';
  hlsVideoSegmentFormat?: 'FMP4' | 'MPEG2-TS';
  streamType: 'buffered';
  /** Seconds. */
  duration: number;
  /** Seconds into the item where the TV starts. */
  startTime: number;
  /**
   * Seconds into the item where the stream's own time 0 is: 0 for direct play (the whole file) and HLS,
   * the start moment for a progressive transcode (Jellyfin cuts it there). The TV's position + this = the
   * item's position; loadMedia's startTime and streamDuration are this much smaller.
   */
  streamOffset: number;
  /** A live progressive transcode: the TV can't seek in it, so a seek loads a new one at that moment. */
  seekByReload: boolean;
  metadata: {
    type: 'movie' | 'tvShow';
    title: string;
    seriesTitle?: string;
    seasonNumber?: number;
    episodeNumber?: number;
    releaseDate?: string;
    images: { url: string; width?: number; height?: number }[];
  };
  textTracks: CastTextTrack[];
  /** The track to switch on after loading (setActiveTrackIds([id])), or undefined for none. */
  activeTextTrackId?: number;
  playSessionId: string;
  mediaSourceId: string;
  playMethod: 'DirectPlay' | 'Transcode';
  audioStreamIndex?: number;
  subtitleStreamIndex?: number;
  /** The same tracks as VideoPlayback, for the picker. */
  audioTracks: VideoTrack[];
  subtitleTracks: SubtitleTrack[];
}

/**
 * The Jellyfin address to hand a Cast device: the server's castUrl (/api/me, the address TVs on the home
 * network reach, JELLYFIN_CAST_URL), else `fallback`, else the signed-in address. No trailing slash.
 * TVs can't always reach the phone's own addresses: a public hostname reached by NAT hairpin may be
 * firewalled from the TV's network, and a Cloudflare tunnel shouldn't carry the stream.
 */
export async function castBaseUrl(fallback?: string): Promise<string> {
  const { jellyfinUrl } = currentSession();
  const cast = await castUrl().catch(() => undefined);
  const base = cast ?? fallback;
  return (base ? normalizeUrl(base) : jellyfinUrl).replace(/\/+$/, '');
}

/** A URL built on the signed-in Jellyfin address, moved onto `base` (castBaseUrl). Other URLs unchanged. */
export function onCastBase<T extends string | undefined>(url: T, base: string): T {
  const { jellyfinUrl } = currentSession();
  return (url && url.startsWith(jellyfinUrl) ? base + url.slice(jellyfinUrl.length) : url) as T;
}

/**
 * PlaybackInfo for a Cast receiver, shaped for react-native-google-cast's loadMedia. Text subtitles are
 * side-loaded as WebVTT from Jellyfin's subtitle endpoint (Videos/{id}/{mediaSourceId}/Subtitles/{index}/
 * Stream.vtt, which converts SRT/ASS/mov_text on the fly, 10.9-12.2), so turning them on, off or over is
 * setActiveTrackIds, no reload. Audio switches and picture subtitles (burn-in) need a new
 * castPlaybackInfo + loadMedia at the current position, and stopTranscode(old playSessionId).
 * Every URL for the TV (stream, subtitles, artwork) is on castBaseUrl: the server's castUrl when it has
 * one, else `streamBaseUrl` (the phone's video address), else the signed-in address.
 */
export async function castPlaybackInfo(
  itemId: string,
  opts: { startSeconds?: number; audioStreamIndex?: number; subtitleStreamIndex?: number; streamBaseUrl?: string; mediaSourceId?: string; hevc?: boolean; ac3?: boolean },
): Promise<CastPlayback> {
  const { token } = currentSession();
  const [base, transcode] = await Promise.all([castBaseUrl(opts.streamBaseUrl), castVideoMode()]);
  const ask = (allowDirectPlay: boolean) =>
    playbackInfo(itemId, {
      startSeconds: opts.startSeconds,
      audioStreamIndex: opts.audioStreamIndex,
      subtitleStreamIndex: opts.subtitleStreamIndex,
      mediaSourceId: opts.mediaSourceId,
      streamBaseUrl: base,
      // `opts.hevc` (the caller's model-name guess) only counts while CAST_HEVC is on.
      profile: castDeviceProfile({ hevc: CAST_HEVC && opts.hevc, ac3: opts.ac3, transcode }),
      allowDirectPlay,
      // Re-encode rather than copy the video into a progressive transcode: a copy starts at the keyframe
      // before the asked moment (input -ss), so the TV's clock and the subtitles would run seconds off.
      // Encoding cuts exactly there. (MediaInfoHelper adds &allowVideoStreamCopy=false to the URL.)
      // HLS keeps the item's own clock, so there Jellyfin may copy H.264 as it is (no GPU work).
      ...(transcode === 'mp4' ? { allowVideoCopy: false } : {}),
    });
  const [first, item] = await Promise.all([ask(true), video.item(itemId).catch(() => undefined)]);
  let pb = first;
  // The Default Media Receiver plays a file's default audio track and can't switch (its API only
  // switches text tracks), so another audio track means Jellyfin's HLS with that track.
  const fileDefault = (pb.audioTracks.find((a) => a.isDefault) ?? pb.audioTracks[0])?.index;
  if (pb.playMethod === 'DirectPlay' && opts.audioStreamIndex !== undefined && opts.audioStreamIndex !== fileDefault) pb = await ask(false);
  // A progressive transcode starts at the asked moment (time 0 there); HLS and direct play at 0.
  const progressive = pb.playMethod === 'Transcode' && !pb.isHls;
  const offset = progressive ? pb.requestedStartSeconds : 0;
  const offsetTicks = Math.round(offset * TICKS_PER_SECOND);
  const textTracks: CastTextTrack[] = pb.subtitleTracks
    .filter((t) => !t.needsBurnIn && t.deliveryMethod !== 'Encode')
    .map((t) => ({
      id: t.index + 1,
      type: 'text',
      subtype: 'subtitles',
      name: t.label,
      language: normalizeLanguage(t.language),
      // From the stream's start: Subtitles/{index}/{startTicks}/Stream.vtt drops cues already over and moves
      // the rest back by that much (SubtitleController.GetSubtitleWithTicks, SubtitleEncoder.FilterEvents, 12.2).
      contentId: `${base}/Videos/${itemId}/${encodeURIComponent(pb.mediaSourceId)}/Subtitles/${t.index}/${offsetTicks ? `${offsetTicks}/` : ''}Stream.vtt?ApiKey=${encodeURIComponent(token)}`,
      contentType: 'text/vtt',
      streamIndex: t.index,
    }));
  const hls = pb.isHls;
  const fmp4 = pb.transcodingContainer === 'mp4';
  const images = [videoImageUrl(item, 'poster', 600), videoImageUrl(item, 'backdrop', 1280)].filter((u): u is string => !!u).map((url) => ({ url: onCastBase(url, base) }));
  const episode = item?.Type === 'Episode';
  const selectedText = textTracks.find((t) => t.streamIndex === pb.subtitleStreamIndex);
  return {
    url: pb.url,
    contentType: hls ? 'application/x-mpegURL' : 'video/mp4',
    ...(hls ? { hlsSegmentFormat: fmp4 ? ('FMP4' as const) : ('TS' as const), hlsVideoSegmentFormat: fmp4 ? ('FMP4' as const) : ('MPEG2-TS' as const) } : {}),
    streamType: 'buffered',
    duration: pb.durationSeconds,
    // Never at or past the end: a LOAD whose startTime is beyond the stream fails on the receiver.
    startTime: progressive ? offset : pb.durationSeconds > 1 ? Math.min(pb.requestedStartSeconds, pb.durationSeconds - 1) : pb.requestedStartSeconds,
    streamOffset: offset,
    seekByReload: progressive,
    metadata: {
      type: episode ? 'tvShow' : 'movie',
      title: item?.Name ?? '',
      ...(episode ? { seriesTitle: item?.SeriesName, seasonNumber: item?.ParentIndexNumber, episodeNumber: item?.IndexNumber } : {}),
      releaseDate: item?.PremiereDate,
      images,
    },
    textTracks,
    activeTextTrackId: selectedText?.id,
    playSessionId: pb.playSessionId,
    mediaSourceId: pb.mediaSourceId,
    playMethod: pb.playMethod,
    audioStreamIndex: pb.audioStreamIndex,
    subtitleStreamIndex: pb.subtitleStreamIndex,
    audioTracks: pb.audioTracks,
    subtitleTracks: pb.subtitleTracks,
  };
}

/**
 * Tells Jellyfin what the video player is doing (POST /Sessions/Playing[/Progress|/Stopped]). This saves
 * the resume point (PositionTicks), marks the item watched near the end (server's "max resume" setting,
 * 90% by default), feeds Continue watching / Next up, keeps a transcode alive and, on "stopped", ends it.
 * Send progress about every 10 s and on pause/seek. Never throws: resolves true when Jellyfin took the
 * report (204), false when it didn't (offline, server down, 4xx).
 * Jellyfin saves the user data before it answers (PlaystateController awaits SessionManager.OnPlaybackStopped,
 * which calls SaveUserData), so a refetch after this resolves sees the new resume point / watched state.
 * A "stopped" at or past the end (12.x: within 1 s of RunTimeTicks; 10.9–10.11: >= RunTimeTicks, or past
 * MaxResumePct on any version) marks the item watched by itself, with PlayedToCompletion for scrobblers.
 * Each report gives up after 10 s (false), so a network that swallows requests can't hold up the
 * player closing or pile up progress reports. A report that timed out may still have reached Jellyfin.
 * No PlaybackInfo is needed first: for direct play Jellyfin takes any PlaySessionId (PlaystateController
 * only checks it for a running transcode) and looks the MediaSourceId up case-insensitively, ignoring
 * one it doesn't know (10.9.11-12.2).
 */
export function reportVideo(
  event: 'start' | 'progress' | 'stopped',
  info: {
    itemId: string;
    positionSeconds: number;
    isPaused: boolean;
    playSessionId: string;
    mediaSourceId: string;
    audioStreamIndex?: number;
    subtitleStreamIndex?: number;
    playMethod: 'DirectPlay' | 'Transcode';
  },
) {
  const path = { start: '/Sessions/Playing', progress: '/Sessions/Playing/Progress', stopped: '/Sessions/Playing/Stopped' }[event];
  return call<unknown>(path, {
    method: 'POST',
    body: {
      ItemId: info.itemId,
      MediaSourceId: info.mediaSourceId,
      PositionTicks: Math.round(Math.max(0, info.positionSeconds) * TICKS_PER_SECOND),
      IsPaused: info.isPaused,
      PlaySessionId: info.playSessionId,
      AudioStreamIndex: info.audioStreamIndex,
      SubtitleStreamIndex: info.subtitleStreamIndex,
      CanSeek: true,
      PlayMethod: info.playMethod,
    },
    timeoutMs: 10_000,
  }).then(
    () => true,
    () => false,
  );
}

/**
 * Marks a movie, episode, season or whole series watched or unwatched (POST/DELETE /UserPlayedItems/{id}).
 * Marking watched also clears the resume point, so it leaves Continue watching: the controller always
 * passes resetPosition=true (PlaystateController.UpdatePlayedStatus, 10.9.11–12.2); a season or series
 * does that for each of its episodes (Folder.MarkPlayed), and on 12.x for every version of a file
 * (Video.PropagatePlayedState).
 */
export function setPlayed(itemId: string, played: boolean) {
  const { userId } = currentSession();
  return call<{ Played?: boolean; PlaybackPositionTicks?: number }>(`/UserPlayedItems/${itemId}`, {
    method: played ? 'POST' : 'DELETE',
    params: { userId },
  });
}

/**
 * Drops a movie or episode from Continue watching and keeps its watched state, play count and last
 * played date: POST /UserItems/{id}/UserData {PlaybackPositionTicks: 0} (10.9+). Continue watching is
 * every item whose user data has PlaybackPositionTicks > 0, watched or not (10.9.11
 * SqliteItemRepository "playbackPositionTicks > 0"; 12.2 BaseItemRepository.TranslateQuery IsResumable),
 * and that call only writes the fields it is given (UserDataManager.SaveUserData(UpdateUserItemDataDto)).
 * jellyfin-web has no such action (10.9.11, 12.2); this is the narrowest call that does it.
 * On 12.x each version of a file (e.g. 1080p and 4K) keeps its own resume point and Continue watching
 * shows the most recently played one, so the other versions (MediaSources) are cleared too; failures
 * there are ignored. Throws if the item itself can't be updated (403 when the account may not change
 * its own data: "EnableUserPreferenceAccess" off, RequestHelpers.AssertCanUpdateUser).
 */
export async function removeFromResume(itemId: string) {
  const { userId } = currentSession();
  const clear = (id: string) =>
    call<{ Played?: boolean; PlaybackPositionTicks?: number }>(`/UserItems/${id}/UserData`, {
      method: 'POST',
      params: { userId },
      body: { PlaybackPositionTicks: 0 },
    });
  await clear(itemId);
  const item = await call<{ MediaSources?: { Id?: string }[] }>(`/Items/${itemId}`, {
    params: { userId, Fields: 'MediaSources' },
  }).catch(() => undefined);
  const others = [...new Set((item?.MediaSources ?? []).map((s) => s.Id ?? '').filter((id) => id && normId(id) !== normId(itemId)))];
  await Promise.all(others.map((id) => clear(id).catch(() => undefined)));
}

// ---------- Video downloads (movies and episodes saved to the phone) ----------
// Checked in the 10.9.11, 10.11.9 and 12.2 source; every call here works on 10.9+ (segments: 10.10+,
// an empty list on 10.9).
// - The file: GET /Items/{id}/Download (LibraryController.GetDownload), the original file byte for byte
//   (PhysicalFile with range processing: Content-Length, Accept-Ranges: bytes, 206 for a Range,
//   Content-Disposition with the file name). ApiKey in the query, so no headers. 403 without the
//   user's "Allow media downloading" (Policies.Download), 404 when the user can't see the item, 400 when
//   it isn't a single file on disk (Video.CanDownload: DVD/Blu-ray folders and non-file sources, e.g.
//   .strm). One Activity log entry per download. The user's remote bitrate limit doesn't apply.
// - "Plays on this phone": PlaybackInfo with this phone's profile (deviceProfile) and the bitrate limit
//   lifted. Jellyfin still applies the user's remote bitrate limit (MediaInfoHelper.GetMaxBitrate; this
//   server caps remote users at about 5 Mbps), and over that limit StreamBuilder.BuildVideoItem skips the
//   codec checks and gives only ContainerBitrateExceedsLimit. So when the only reasons are bitrate or
//   subtitle ones, the file is checked here against the same profile (fitsProfile).
// - Subtitles: GET /Videos/{id}/{mediaSourceId}/Subtitles/{index}/Stream.vtt (SubtitleController,
//   no auth needed) converts any text track (SRT, ASS/SSA without styling, mov_text, VTT, embedded or a
//   separate file) to WebVTT. Picture tracks (PGS, DVD, DVB) can't be converted.
// - Images: GET /Items/{id}/Images/{type}?tag= needs no auth (ImageController.GetItemImage).

/** A text subtitle saved next to a downloaded video (WebVTT). */
export interface DownloadSubtitle {
  /** Jellyfin's stream index (the same as in audioTracks / embeddedSubtitles). */
  index: number;
  /** As Jellyfin stores it, usually ISO 639-2 ("eng"). */
  language?: string;
  /** Jellyfin's DisplayTitle ("English - SUBRIP", "Signs & Songs - English - ASS - Forced"). */
  label: string;
  kind: SubtitleTrack['kind'];
  /** Plain GET, no headers, no token: the track as WebVTT. */
  url: string;
}

export interface VideoDownloadPlan {
  itemId: string;
  /** The version that is downloaded. Report offline plays and check for changes with it. */
  mediaSourceId: string;
  /**
   * 'original': the file as it is on the server, from `url`. 'remux': this phone can't play the file as it
   * is, but the Twuanflix server can repackage it (MKV to MP4 for iPhone): ask with
   * twuanflix.remuxPrepare(itemId, remux.mediaSourceId), poll remuxStatus until 'ready', download
   * remuxFileUrl(job.url), then remuxRelease(job.jobId). url stays null for 'remux'.
   */
  kind: 'original' | 'remux';
  /** Plain GET, no headers (ApiKey in the query): the original file. null for 'remux' and when it can't be saved to this phone. */
  url: string | null;
  /** Only for kind 'remux'. expectedBytes: the server's estimate of the MP4's size (the ready job gives the exact one). */
  remux?: { mediaSourceId: string; expectedBytes: number };
  /** Why it can't be saved: 'policy' = the account may not download; 'format' = this phone can't play the file, and the server can't repackage it for this phone (or isn't set up to); 'notFile' = not a single file on the server (disc folder, .strm, remote). */
  reason?: 'policy' | 'format' | 'notFile';
  /** From Jellyfin's last scan of the file (0 = unknown); for 'remux', the expected MP4 size. Keep it for checkDownloads; the bytes received may differ. */
  sizeBytes: number;
  /** The saved file's extension, lower case, no dot ("mp4", "mkv"); 'mp4' for 'remux'. Save the file with it. */
  container: string;
  durationSeconds: number;
  /** Text subtitles worth saving (see pickDownloadSubtitles), at most 4. */
  subtitles: DownloadSubtitle[];
  /** What's in the saved file, for the offline track picker (Jellyfin's indexes; for 'remux' the converted codecs, same order). directPlayable = this phone decodes it. */
  audioTracks: VideoTrack[];
  /** Subtitle tracks inside the saved file (none for 'remux'). deliveredInStream = the phone's player shows it from the file. */
  embeddedSubtitles: SubtitleTrack[];
  segments: MediaSegment[];
  /** Plain GETs, no headers. poster: 2:3 (an episode's is its show's); still: 16:9 (episode still, else a thumb or backdrop); backdrop: 16:9 art. */
  images: { poster?: string; still?: string; backdrop?: string };
  /** The item as /Items/{id} gives it (names, ids, index numbers, overview, runtime, image tags, UserData). */
  item: VideoItem;
  /** The server's resume point and watched state when the plan was made. */
  serverPosition: number;
  serverPlayed: boolean;
}

export interface OfflinePlay {
  itemId: string;
  mediaSourceId: string;
  /** Where the viewing stopped. */
  positionSeconds: number;
  /** Watched to the end (or into the credits): sent as the full length, so Jellyfin marks it watched and Trakt scrobbles it. */
  finished: boolean;
  /** When the viewing stopped, ms since 1970 (phone clock). */
  at: number;
  /** The downloaded file's length (plan.durationSeconds). */
  durationSeconds: number;
  /**
   * When Jellyfin last took a report of this viewing (ms, phone clock), if it took any: the player's own
   * start/progress reports before the connection went, or a sync whose start went out but whose stop
   * didn't (syncOfflinePlay sets it). Then the start isn't sent again, and Jellyfin closing the play by
   * itself 5-10 minutes after that report (its idle check) doesn't count as a newer play.
   */
  heardAt?: number;
}

/** Above any bitrate in a home library (Int32 on the server), so only the user's remote limit can cap it. */
const DOWNLOAD_MAX_BITRATE = 1_000_000_000;

/** This phone's profile with no bitrate limit: same containers, codecs and conditions as for streaming. */
function downloadProfile(os: string = Platform.OS): DeviceProfile {
  return { ...deviceProfile(os), MaxStreamingBitrate: DOWNLOAD_MAX_BITRATE, MaxStaticBitrate: DOWNLOAD_MAX_BITRATE };
}

/** TranscodeReasons that don't mean "this phone can't play the file from disk". */
const DOWNLOAD_IGNORED_REASONS = ['ContainerBitrateExceedsLimit', 'VideoBitrateNotSupported', 'AudioBitrateNotSupported', 'SubtitleCodecNotSupported'];

const csv = (s?: string) => (s ?? '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
const fileExt = (src: Pick<MediaSourceDto, 'Path' | 'Container'>) => (src.Path?.match(/\.([a-z0-9]+)$/i)?.[1] ?? csv(src.Container)[0] ?? '').toLowerCase();
/** The names a profile may use for this file's container: its extension plus Jellyfin's Container list ("mov,mp4,m4a,…"). */
const containerNames = (src: Pick<MediaSourceDto, 'Path' | 'Container'>) => [...new Set([fileExt(src), ...csv(src.Container)].filter(Boolean))];

/** Jellyfin's ConditionProcessor for one condition: a missing value passes unless IsRequired. */
function conditionHolds(c: ProfileCondition, v: MediaStreamDto): boolean {
  const actual = ({
    Width: v.Width, Height: v.Height, VideoProfile: v.Profile, VideoBitDepth: v.BitDepth, VideoCodecTag: v.CodecTag, VideoLevel: v.Level, VideoRangeType: v.VideoRangeType,
  } as Record<string, string | number | undefined>)[c.Property];
  if (actual === undefined || actual === null || actual === '') return !c.IsRequired;
  const a = String(actual).toLowerCase(), want = c.Value.toLowerCase();
  switch (c.Condition) {
    case 'Equals': return a === want;
    case 'NotEquals': return a !== want;
    case 'EqualsAny': return want.split('|').includes(a);
    case 'LessThanEqual': return Number(actual) <= Number(c.Value);
    case 'GreaterThanEqual': return Number(actual) >= Number(c.Value);
  }
}

/**
 * Whether the phone's player plays this file as it is, by the profile's DirectPlayProfiles and Video
 * CodecProfiles (what StreamBuilder checks, minus bitrate). Audio: the file's default track.
 */
function fitsProfile(src: MediaSourceDto, profile: DeviceProfile): boolean {
  const streams = src.MediaStreams ?? [];
  const v = streams.find((s) => s.Type === 'Video');
  const audio = streams.filter((s) => s.Type === 'Audio');
  const a = audio.find((s) => s.Index === src.DefaultAudioStreamIndex) ?? audio.find((s) => s.IsDefault) ?? audio[0];
  const containers = containerNames(src);
  const vc = v?.Codec?.toLowerCase(), ac = a?.Codec?.toLowerCase();
  if (!v || !vc) return false;
  const direct = profile.DirectPlayProfiles.some(
    (p) =>
      p.Type === 'Video' &&
      csv(p.Container).some((c) => containers.includes(c)) &&
      (!p.VideoCodec || csv(p.VideoCodec).includes(vc)) &&
      (!a || !p.AudioCodec || (!!ac && csv(p.AudioCodec).includes(ac))),
  );
  if (!direct) return false;
  return profile.CodecProfiles.every(
    (cp) =>
      cp.Type !== 'Video' ||
      (cp.Codec && !csv(cp.Codec).includes(vc)) ||
      (cp.Container && !csv(cp.Container).some((c) => containers.includes(c))) ||
      cp.Conditions.every((c) => conditionHolds(c, v)),
  );
}

const isTextSub = (s: MediaStreamDto) => s.IsTextSubtitleStream ?? TEXT_SUBS.includes((s.Codec ?? '').toLowerCase());

/** The file's tracks as the offline player sees them (no Jellyfin in between: only what's in the file). */
function offlineTracks(src: MediaSourceDto, profile: DeviceProfile, os: string = Platform.OS) {
  const streams = src.MediaStreams ?? [];
  const containers = containerNames(src);
  const audioCodecs = directAudioCodecs(os);
  const label = (s: MediaStreamDto) => s.DisplayTitle || s.Title || s.Language || `Track ${s.Index}`;
  const common = (s: MediaStreamDto) => ({
    index: s.Index,
    label: label(s),
    title: s.Title || undefined,
    language: s.Language || undefined,
    codec: s.Codec?.toLowerCase() || undefined,
    isDefault: !!s.IsDefault,
    isForced: !!s.IsForced,
  });
  const embeds = (s: MediaStreamDto) =>
    profile.SubtitleProfiles.some(
      (sp) => sp.Method === 'Embed' && sp.Format.toLowerCase() === (s.Codec ?? '').toLowerCase() && (!sp.Container || csv(sp.Container).some((c) => containers.includes(c))),
    );
  const audioTracks: VideoTrack[] = streams
    .filter((s) => s.Type === 'Audio')
    .map((s) => ({
      ...common(s),
      isSelected: s.Index === src.DefaultAudioStreamIndex,
      channels: s.Channels ?? undefined,
      channelLayout: shortLayout(s.ChannelLayout, s.Channels),
      directPlayable: audioCodecs.includes((s.Codec ?? '').toLowerCase()),
    }));
  const embeddedSubtitles: SubtitleTrack[] = streams
    .filter((s) => s.Type === 'Subtitle' && !s.IsExternal)
    .map((s) => {
      const base = common(s);
      const inFile = embeds(s);
      return {
        ...base,
        isSelected: false,
        isHearingImpaired: !!s.IsHearingImpaired,
        isExternal: false,
        kind: subtitleKind({ ...base, isHearingImpaired: !!s.IsHearingImpaired }),
        deliveryMethod: inFile ? 'Embed' : undefined,
        deliveredInStream: inFile,
        // Offline there is no server to burn it in: a picture track the player can't draw can't be shown.
        needsBurnIn: !inFile && !isTextSub(s),
      };
    });
  return { audioTracks, embeddedSubtitles };
}

// ---- Repackaged ("remux") downloads ----
// The Twuanflix server's rules (server/src/remuxPlan.ts; keep the two in step): video copied (H.264 8-bit
// or HEVC, progressive, not pure Dolby Vision; HEVC tagged hvc1), every audio track kept, audio the
// iPhone plays in MP4 copied, the rest E-AC-3 640k (more than 2 channels, 7.1 folded to 5.1) or AAC 256k;
// chapters kept; no subtitles in the file (saved next to it as WebVTT, as for originals).

const REMUX_COPY_AUDIO = ['aac', 'ac3', 'eac3', 'mp3', 'alac'];
const REMUX_PURE_DV = ['dovi', 'doviinvalid', 'doviwithel', 'doviwithelhdr10plus'];

function remuxAudioOut(s: MediaStreamDto): { codec: string; channels?: number; bitrate?: number } {
  const codec = (s.Codec ?? '').toLowerCase();
  if (REMUX_COPY_AUDIO.includes(codec)) return { codec, channels: s.Channels, bitrate: s.BitRate };
  const ch = s.Channels ?? 0;
  if (ch > 2) return { codec: 'eac3', channels: Math.min(ch, 6), bitrate: 640_000 };
  return { codec: 'aac', channels: s.Channels, bitrate: 256_000 };
}

/**
 * The file as the server's remux would make it, when this phone plays that from disk: its audio tracks
 * (as offlineTracks gives them) and the expected size. null when the video can't be copied (VP9, AV1,
 * MPEG-2, interlaced, 10-bit H.264, pure Dolby Vision) or the result still wouldn't play here (Android
 * can't decode E-AC-3, so a DTS MKV stays unplayable there).
 */
export function remuxable(src: MediaSourceDto, profile: DeviceProfile, os: string = Platform.OS): { audioTracks: VideoTrack[]; expectedBytes: number } | null {
  if ((src.Protocol && src.Protocol !== 'File') || src.IsRemote || ['Dvd', 'BluRay', 'Iso'].includes(src.VideoType ?? '')) return null;
  const streams = (src.MediaStreams ?? []).filter((s) => !s.IsExternal);
  const v = streams.find((s) => s.Type === 'Video');
  const vc = v?.Codec?.toLowerCase();
  if (!v || (vc !== 'h264' && vc !== 'hevc') || v.IsInterlaced) return null;
  if (vc === 'hevc' && REMUX_PURE_DV.includes((v.VideoRangeType ?? '').toLowerCase())) return null;
  const audio = streams.filter((s) => s.Type === 'Audio');
  const out = audio.map((s) => ({ s, o: remuxAudioOut(s) }));
  const remuxed: MediaSourceDto = {
    ...src,
    Path: undefined,
    Container: 'mp4',
    MediaStreams: [{ ...v, CodecTag: vc === 'hevc' ? 'hvc1' : 'avc1' }, ...out.map(({ s, o }) => {
        // A converted track (DTS-HD 7.1 -> E-AC-3 5.1) mustn't keep the source's "DTS-HD MA 7.1" name or
        // layout: the label falls back to Title/Language and the layout comes from the channel count.
        const converted = o.codec !== (s.Codec ?? '').toLowerCase() || o.channels !== s.Channels;
        return { ...s, Codec: o.codec, Channels: o.channels, ...(converted ? { DisplayTitle: undefined, ChannelLayout: undefined } : {}) };
      }),
    ],
  };
  // Same profile checks as an original (H.264 profile and bit depth, size limits, the default audio's codec).
  if (!fitsProfile(remuxed, profile)) return null;
  const seconds = ticksToSeconds(src.RunTimeTicks);
  const inAudio = audio.reduce((n, s) => n + (s.BitRate ?? 0), 0);
  const videoBits = v.BitRate || (src.Bitrate ? Math.max(0, src.Bitrate - inAudio) : 0);
  const outAudio = out.reduce((n, { o }) => n + (o.bitrate ?? 0), 0);
  const expectedBytes = seconds && videoBits ? Math.round((((videoBits + outAudio) * seconds) / 8) * 1.01) : src.Size ?? 0;
  return { audioTracks: offlineTracks(remuxed, profile, os).audioTracks, expectedBytes };
}

/**
 * Text subtitles to save with a download, at most `max`, in this order (duplicates skipped):
 *  1. with a remembered subtitle language: the best track of the remembered kind in it (as pickTracks
 *     ranks them), then its signs/forced tracks;
 *  2. signs/forced tracks in the audio language (remembered, else the file's default audio), for
 *     foreign-language bits in a film watched without subtitles;
 *  3. with no remembered subtitle language ("off" too), or none found for it: the file's default text
 *     track, then the best English one and English signs.
 */
export function pickDownloadSubtitles(
  subs: Pick<SubtitleTrack, 'index' | 'language' | 'label' | 'kind' | 'isDefault'>[],
  audioLanguage: string | undefined,
  pref: TrackPreference | undefined,
  max = 4,
): number[] {
  const out: number[] = [];
  const add = (t?: { index: number }) => {
    if (t && !out.includes(t.index) && out.length < max) out.push(t.index);
  };
  const best = (lang: string | undefined, order: SubtitleTrack['kind'][]) =>
    subs
      .filter((t) => sameLanguage(t.language, lang) && order.includes(t.kind))
      .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || Number(b.isDefault) - Number(a.isDefault) || a.index - b.index)[0];
  const signs = (lang: string | undefined) => subs.filter((t) => t.kind === 'signs' && sameLanguage(t.language, lang));
  const wanted = pref?.subtitleLanguage && pref.subtitleLanguage !== 'off' ? pref.subtitleLanguage : undefined;
  let found = false;
  if (wanted) {
    const kind = pref?.subtitleKind ?? 'full';
    const order: SubtitleTrack['kind'][] = kind === 'full' ? ['full', 'sdh', 'signs'] : kind === 'sdh' ? ['sdh', 'full', 'signs'] : ['signs'];
    const first = best(wanted, order);
    found = !!first;
    add(first);
    signs(wanted).forEach(add);
  }
  if (audioLanguage) signs(audioLanguage).forEach(add);
  if (!found) {
    add(subs.find((t) => t.isDefault));
    add(best('en', ['full', 'sdh', 'signs']));
    signs('en').forEach(add);
  }
  return out;
}

/**
 * Everything needed to download a movie or episode and play it offline. Requests (10.9+): the item with
 * its media sources and CanDownload, PlaybackInfo with this phone's profile, segments, and the user's
 * download permission (cached for the app run). Media URLs use `streamBaseUrl` (the direct video
 * address) when given. The track preference remembered for the show (series id) or movie decides the
 * subtitles. Throws when Jellyfin can't be reached (JellyfinError / network error).
 */
export async function downloadPlan(itemId: string, opts: { streamBaseUrl?: string; remux?: boolean } = {}): Promise<VideoDownloadPlan> {
  const { jellyfinUrl, userId, token } = currentSession();
  const base = (opts.streamBaseUrl ? normalizeUrl(opts.streamBaseUrl) : jellyfinUrl).replace(/\/+$/, '');
  const profile = downloadProfile();
  const full = await call<VideoItem & { MediaSources?: MediaSourceDto[]; CanDownload?: boolean; Path?: string }>(`/Items/${itemId}`, {
    params: { userId, Fields: `${VIDEO_FIELDS},ProviderIds,DateCreated,MediaSources,CanDownload` },
  });
  const [allowed, pbRes, segments, pref, remuxOn] = await Promise.all([
    canDownload(),
    // SubtitleStreamIndex -1 (applies to the named source only): a default picture subtitle mustn't make
    // the file "unplayable" here; subtitles are saved separately.
    call<PlaybackInfoResponse>(`/Items/${itemId}/PlaybackInfo`, {
      method: 'POST',
      body: {
        UserId: userId,
        MaxStreamingBitrate: DOWNLOAD_MAX_BITRATE,
        MediaSourceId: normId(itemId),
        SubtitleStreamIndex: -1,
        DeviceProfile: profile,
        EnableDirectPlay: true,
        EnableDirectStream: false,
        EnableTranscoding: true,
        AutoOpenLiveStream: false,
      },
    }).catch(() => undefined),
    video.segments(itemId),
    getTrackPref(full.SeriesId ?? normId(itemId)).catch(() => undefined),
    opts.remux ?? remuxAvailable(),
  ]);
  const { MediaSources: itemSources, CanDownload: itemCanDownload, Path: _path, ...item } = full;
  // PlaybackInfo's copy has DefaultAudioStreamIndex and TranscodeReasons; the item's is the fallback.
  const sources = pbRes?.MediaSources?.length ? pbRes.MediaSources : itemSources ?? [];
  const src = sources.find((s) => normId(s.Id) === normId(itemId)) ?? sources[0];
  const durationSeconds = ticksToSeconds(src?.RunTimeTicks ?? item.RunTimeTicks);
  const ud = item.UserData ?? {};
  const plan: VideoDownloadPlan = {
    itemId: item.Id ?? itemId,
    mediaSourceId: src?.Id ?? normId(itemId),
    kind: 'original',
    url: null,
    sizeBytes: src?.Size ?? 0,
    container: src ? fileExt(src) : '',
    durationSeconds,
    subtitles: [],
    audioTracks: [],
    embeddedSubtitles: [],
    segments,
    images: downloadImages(item),
    item,
    serverPosition: ticksToSeconds(ud.PlaybackPositionTicks),
    serverPlayed: !!ud.Played,
  };
  if (!src) return { ...plan, reason: 'notFile' };

  const tracks = offlineTracks(src, profile);
  plan.audioTracks = tracks.audioTracks;
  plan.embeddedSubtitles = tracks.embeddedSubtitles;
  const allSubs = (src.MediaStreams ?? []).filter((s) => s.Type === 'Subtitle' && isTextSub(s));
  const subRows = allSubs.map((s) => {
    const b = { title: s.Title || undefined, label: s.DisplayTitle || s.Title || s.Language || `Track ${s.Index}`, isForced: !!s.IsForced, isHearingImpaired: !!s.IsHearingImpaired };
    return { index: s.Index, language: s.Language || undefined, label: b.label, kind: subtitleKind(b), isDefault: !!s.IsDefault };
  });
  const defaultAudio = tracks.audioTracks.find((a) => a.isSelected) ?? tracks.audioTracks.find((a) => a.isDefault) ?? tracks.audioTracks[0];
  const picked = pickDownloadSubtitles(subRows, pref?.audioLanguage ?? defaultAudio?.language, pref);
  plan.subtitles = picked.map((i) => {
    const r = subRows.find((x) => x.index === i)!;
    return {
      index: r.index,
      language: r.language,
      label: r.label,
      kind: r.kind,
      // No token: the endpoint takes none (SubtitleController.GetSubtitle has no [Authorize], 10.9.11-12.2),
      // and this address is kept on disk until the file is saved.
      url: `${base}/Videos/${normId(plan.itemId)}/${encodeURIComponent(plan.mediaSourceId)}/Subtitles/${r.index}/Stream.vtt`,
    };
  });

  // Why it can't be saved, most basic first. Video.CanDownload: a file on disk, not a disc folder.
  const notFile = (src.Protocol && src.Protocol !== 'File') || src.IsRemote || src.VideoType === 'Dvd' || src.VideoType === 'BluRay';
  if (notFile) return { ...plan, reason: 'notFile' };
  // CanDownload = file ok && "Allow media downloading" (BaseItem.CanDownload(user)).
  if (!allowed || itemCanDownload === false) return { ...plan, reason: 'policy' };
  if (pbRes?.ErrorCode === 'NotAllowed') return { ...plan, reason: 'policy' };
  const reasons = src.TranscodeReasons ?? [];
  const playable = pbRes?.MediaSources?.length
    ? !!src.SupportsDirectPlay || (reasons.every((r) => DOWNLOAD_IGNORED_REASONS.includes(r)) && fitsProfile(src, profile))
    : fitsProfile(src, profile);
  if (!playable) {
    const remux = remuxOn ? remuxable(src, profile) : null;
    if (!remux) return { ...plan, reason: 'format' };
    return {
      ...plan,
      kind: 'remux',
      remux: { mediaSourceId: plan.mediaSourceId, expectedBytes: remux.expectedBytes },
      sizeBytes: remux.expectedBytes,
      container: 'mp4',
      audioTracks: remux.audioTracks,
      embeddedSubtitles: [],
    };
  }
  return { ...plan, url: `${base}/Items/${encodeURIComponent(plan.mediaSourceId)}/Download?${new URLSearchParams({ ApiKey: token })}` };
}

/** Image URLs for a download (no auth needed). Episodes: the show's poster and the episode's still. */
function downloadImages(item: VideoItem): VideoDownloadPlan['images'] {
  const { jellyfinUrl } = currentSession();
  const img = (id: string | undefined, type: string, tag: string | undefined, width: number) =>
    id && tag ? `${jellyfinUrl}/Items/${id}/Images/${type}?maxWidth=${width}&quality=90&tag=${tag}` : undefined;
  const episode = item.Type === 'Episode';
  return {
    poster: episode ? img(item.SeriesId, 'Primary', item.SeriesPrimaryImageTag, 600) : videoImageUrl(item, 'poster', 600),
    still: videoImageUrl(item, 'thumb', 960),
    backdrop: videoImageUrl(item, 'backdrop', 1280),
  };
}

/**
 * Whether each of these movies/episodes can be downloaded, and how big it is, with one request per 60
 * (GET /Items?Ids=&Fields=MediaSources,CanDownload, 10.9+). For list screens ("Download season?
 * About 9.6 GB"): it checks the file against this phone's profile here, without PlaybackInfo, so it can
 * differ from downloadPlan in rare cases; downloadPlan decides. Items the user can't see are left out.
 * Assumes the account may download (check canDownload() first). ok rows say how: kind 'original' (the
 * file as it is) or 'remux' (the Twuanflix server repackages it; sizeBytes is the expected MP4 size).
 * `remux` overrides asking the Twuanflix server whether it can repackage (remuxAvailable).
 */
export async function downloadCheck(
  itemIds: string[],
  opts: { remux?: boolean } = {},
): Promise<{ itemId: string; mediaSourceId: string; ok: boolean; kind?: 'original' | 'remux'; reason?: 'format' | 'notFile'; sizeBytes: number }[]> {
  const profile = downloadProfile();
  const [rows, remuxOn] = await Promise.all([
    itemsByIds<{ Id: string; MediaSources?: MediaSourceDto[]; CanDownload?: boolean }>(itemIds, { Fields: 'MediaSources,CanDownload', EnableImages: false, EnableUserData: false }),
    opts.remux ?? remuxAvailable(),
  ]);
  return rows.map((r) => {
    const src = r.MediaSources?.find((s) => normId(s.Id) === normId(r.Id)) ?? r.MediaSources?.[0];
    const base = { itemId: r.Id, mediaSourceId: src?.Id ?? normId(r.Id), sizeBytes: src?.Size ?? 0 };
    if (!src || (src.Protocol && src.Protocol !== 'File') || src.IsRemote || src.VideoType === 'Dvd' || src.VideoType === 'BluRay') return { ...base, ok: false, reason: 'notFile' as const };
    if (fitsProfile(src, profile)) return { ...base, ok: true, kind: 'original' as const };
    const remux = remuxOn ? remuxable(src, profile) : null;
    return remux ? { ...base, ok: true, kind: 'remux' as const, sizeBytes: remux.expectedBytes } : { ...base, ok: false, reason: 'format' as const };
  });
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Jellyfin's default MinResumePct: a stop before this share of the runtime saves no resume point. */
const MIN_RESUME_SHARE = 0.05;

/**
 * Jellyfin closes a play it hasn't heard from in over 5 minutes, at the last reported position
 * (SessionManager.CheckForIdlePlayback, a 5-minute timer, 10.9.11-12.2): within 10 minutes of the last
 * report. On 12.x that stop moves LastPlayedDate (when past MinResumePct), which isn't a newer play.
 * Plus a minute for the phone's and the server's clocks disagreeing.
 */
const IDLE_STOP_MS = 11 * 60_000;
/** Slack for the phone's clock against the server's when comparing with heardAt. */
const CLOCK_SLACK_MS = 2 * 60_000;

/**
 * Whether the server has a play of the item newer than this offline viewing, from its UserData
 * LastPlayedDate (as /Items or /UserItems/{id}/UserData give it): then the server's resume point and
 * watched state win (the player resumes from them; syncOfflinePlay sends nothing). A LastPlayedDate up to
 * 11 minutes after p.heardAt is Jellyfin closing this same viewing itself, not a newer play.
 * Jellyfin's dates have 7 decimals, which Date.parse doesn't take on every engine: use this, not Date.parse.
 */
export function serverPlayIsNewer(p: Pick<OfflinePlay, 'at' | 'heardAt'>, lastPlayedDate: string | undefined): boolean {
  const server = jfTime(lastPlayedDate);
  if (server === undefined) return false;
  return server > Math.max(p.at, p.heardAt ? p.heardAt + IDLE_STOP_MS : 0);
}

/**
 * Sends one offline viewing to Jellyfin as a normal play from this phone, so resume, watched state,
 * Continue watching, Next up and scrobbler plugins (Trakt) catch up:
 *  1. GET /UserItems/{id}/UserData (10.9+) for the item and, if different, the version: when the server
 *     has a play newer than this viewing (serverPlayIsNewer, e.g. watched on the TV since), nothing is
 *     sent: 'server-newer'. Also when Jellyfin already took this viewing as watched (p.heardAt set, p
 *     finished, and the server says watched with no resume point since about p.heardAt, 12.x): its own
 *     idle stop counted it, and a second stop would scrobble it twice.
 *  2. Unless Jellyfin already heard this viewing start (p.heardAt), POST /Sessions/Playing with a fresh
 *     PlaySessionId, PlayMethod DirectPlay, position 0, then wait about 2 s.
 *  3. POST /Sessions/Playing/Stopped with the position; when finished, the full length
 *     (>= RunTimeTicks, which Jellyfin counts as watched on every version, whatever "max resume" is),
 *     or no position at all if the length is unknown (Jellyfin then assumes it was played to the end).
 * What Jellyfin does (SessionManager, UserDataManager.UpdatePlayState): the start adds 1 to PlayCount and
 * sets LastPlayedDate to now (12.x: only while not yet watched); on 10.9-10.11 it also clears "watched"
 * until the stop says otherwise, like any rewatch. The stop saves the resume point, or marks it watched
 * and clears the resume point (12.x: also on its other versions), and sets PlayedToCompletion; on 12.x
 * it also sets LastPlayedDate (past MinResumePct). The stop doesn't need a start (no session state is
 * checked). Trakt (jellyfin-plugin-trakt ServerMediator): the start sends scrobble/start; the stop sends
 * scrobble/stop at 100% when PlayedToCompletion (a watched entry at the sync time), else scrobble/pause
 * at the position. The stop doesn't depend on the start; the gap keeps the two Trakt calls in order.
 * A viewing that stopped before 5% of the runtime and isn't finished is not sent ('synced'): Jellyfin
 * would save nothing from it, and on 10.9-10.11 the start alone would unmark a watched episode.
 * Send only the newest viewing per item (an older one would come back 'server-newer' after it). If the
 * start went out but the stop failed after retries, 'failed' is returned and p.heardAt is set on the
 * object passed in (save it), so the next try sends only the stop. 404 (item gone, or no access) is
 * 'failed' too; drop records for items checkDownloads calls 'removed'.
 */
export async function syncOfflinePlay(p: OfflinePlay): Promise<'synced' | 'server-newer' | 'failed'> {
  const { userId } = currentSession();
  const duration = Math.max(0, p.durationSeconds);
  if (!p.finished && duration > 0 && p.positionSeconds < duration * MIN_RESUME_SHARE) return 'synced';
  try {
    const ids = [...new Set([normId(p.itemId), normId(p.mediaSourceId || p.itemId)])];
    const datas = await Promise.all(
      ids.map((id) => call<{ LastPlayedDate?: string; Played?: boolean; PlaybackPositionTicks?: number }>(`/UserItems/${id}/UserData`, { params: { userId } })),
    );
    const newest = datas.reduce<(typeof datas)[number] | undefined>((a, d) => ((jfTime(d?.LastPlayedDate) ?? 0) > (jfTime(a?.LastPlayedDate) ?? 0) ? d : a), undefined);
    if (serverPlayIsNewer(p, newest?.LastPlayedDate)) return 'server-newer';
    const counted = p.heardAt !== undefined && p.finished && datas.some(
      (d) => d?.Played && !d.PlaybackPositionTicks && (jfTime(d.LastPlayedDate) ?? 0) >= p.heardAt! - CLOCK_SLACK_MS,
    );
    if (counted) return 'server-newer';
  } catch {
    return 'failed';
  }
  const playSessionId = randomHex();
  const common = { ItemId: p.itemId, MediaSourceId: p.mediaSourceId || normId(p.itemId), PlaySessionId: playSessionId, PlayMethod: 'DirectPlay', CanSeek: true };
  if (p.heardAt === undefined) {
    try {
      await call<unknown>('/Sessions/Playing', { method: 'POST', body: { ...common, PositionTicks: 0, IsPaused: false }, timeoutMs: 15_000 });
    } catch {
      return 'failed';
    }
    p.heardAt = Date.now();
    await wait(2000);
  }
  const positionTicks = p.finished
    ? duration > 0 ? Math.ceil(Math.max(duration, p.positionSeconds) * TICKS_PER_SECOND) : undefined
    : Math.round(Math.max(0, p.positionSeconds) * TICKS_PER_SECOND);
  for (const delay of [0, 2000, 5000]) {
    if (delay) await wait(delay);
    try {
      await call<unknown>('/Sessions/Playing/Stopped', { method: 'POST', body: { ...common, PositionTicks: positionTicks, Failed: false }, timeoutMs: 15_000 });
      return 'synced';
    } catch (e) {
      // A 4xx won't get better by retrying.
      if (e instanceof JellyfinError && e.status >= 400 && e.status < 500) break;
    }
  }
  return 'failed';
}

/**
 * Which downloads are gone or replaced on the server (GET /Items?Ids=&Fields=MediaSources, one request
 * per 60, 10.9+): 'removed' = the user can't see the item any more (deleted, or access taken away);
 * 'changed' = the downloaded version is no longer among its media sources, or its size differs (a new
 * file at the same place); else 'ok'. Throws when Jellyfin can't be reached (treat as "unknown", never
 * as removed). An upgrade that renames the file (Sonarr/Radarr) usually gives the episode or movie a new
 * id, so it shows as 'removed'.
 */
export async function checkDownloads(entries: { itemId: string; mediaSourceId: string; sizeBytes: number }[]): Promise<{ itemId: string; state: 'ok' | 'removed' | 'changed' }[]> {
  const rows = await itemsByIds<{ Id: string; MediaSources?: { Id?: string; Size?: number }[] }>(
    [...new Set(entries.map((e) => e.itemId))],
    { Fields: 'MediaSources', EnableImages: false, EnableUserData: false },
  );
  const byId = new Map(rows.map((r) => [normId(r.Id), r]));
  return entries.map((e) => {
    const r = byId.get(normId(e.itemId));
    if (!r) return { itemId: e.itemId, state: 'removed' as const };
    const src = (r.MediaSources ?? []).find((s) => s.Id && normId(s.Id) === normId(e.mediaSourceId || e.itemId));
    if (!src) return { itemId: e.itemId, state: 'changed' as const };
    if (e.sizeBytes > 0 && src.Size && src.Size !== e.sizeBytes) return { itemId: e.itemId, state: 'changed' as const };
    return { itemId: e.itemId, state: 'ok' as const };
  });
}

// ---------- Recap ----------
// Built only from what Jellyfin keeps per user and item (UserData: Played, PlayCount, LastPlayedDate);
// there is no play history without the Playback Reporting plugin. So for "month" and "year" each item
// counts once, by its LastPlayedDate. Checked in the 10.9.11 and 12.2 source:
// - /Items Filters=IsPlayed + SortBy=DatePlayed (newest first) is the cheapest server-side cut: there is
//   no "played since" filter (MinDateLastSavedForUser filters the item's own DateLastSaved, not user
//   data: 12.2 BaseItemRepository.TranslateQuery, 10.9 SqliteItemRepository). We page until the dates
//   fall before the period. DatePlayed = UserData.LastPlayedDate (12.2: newest of the item and its
//   alternate versions, OrderMapper); items without one sort last.
// - When Jellyfin sets LastPlayedDate: songs on every start (SessionManager.OnPlaybackStart, Audio has
//   no resume); videos on start when not yet watched, and on any progress/stop report that saves a spot
//   or finishes it, so starting a rewatch moves a watched episode into this month. "Mark watched" sets it
//   to now when it had none (BaseItem.MarkPlayed), so marking a whole show watched counts every episode
//   today. PlayCount counts starts, not completions.
// - Series progress uses the series' own UserData: UnplayedItemCount, and RecursiveItemCount
//   (Fields=RecursiveItemCount). Both count episodes on disk, never missing/virtual ones, and include
//   specials (season 0): 12.2 ItemCountService.GetPlayedAndTotalCount (IsCountableLeaf: !IsFolder &&
//   !IsVirtualItem); 10.9 Series.GetRecursiveChildCount (Episode, IsVirtualItem=false) and
//   Folder.FillUserDataDtoValues (IsPlayed=false, IsVirtualItem=false). Same numbers Jellyfin shows.

export type RecapPeriod = 'month' | 'year' | 'all';

export interface RecapShow {
  /** The series (poster, Name, Id for the show page). */
  series: VideoItem;
  /** Episodes watched / on disk, all time, specials included (Jellyfin's own counts). */
  watched: number;
  total: number;
  /** watched / total × 100, one decimal. */
  percent: number;
  /** Episodes of this show counted in the period. */
  inPeriod: number;
  /** Seasons of the episodes counted in the period, specials left out: "S1–S8", "S3". */
  seasonsLabel?: string;
  /** Newest LastPlayedDate among them (ISO). */
  lastPlayed?: string;
}

export interface VideoRecap {
  period: RecapPeriod;
  /** Start of the period (ISO); undefined for all time. */
  since?: string;
  /** Running time of the episodes and movies counted, each once (rewatches aren't counted twice). */
  hours: number;
  episodes: number;
  movies: number;
  /** Most recently watched first. */
  shows: RecapShow[];
  /** Most recently watched first. */
  moviesWatched: VideoItem[];
  /** Up to 5; each show and movie counts once (not per episode). */
  topGenres: { name: string; count: number }[];
}

export interface MusicRecap {
  period: RecapPeriod;
  since?: string;
  /** All time: Σ PlayCount × length. Month/year: each song played in the period once × its length. */
  minutes: number;
  songs: number;
  artists: number;
  /** Up to 10, by plays (all-time play counts of the songs counted). */
  topArtists: { id: string; name: string; plays: number; imageTag?: string }[];
  /** Up to 10 songs (Audio items, usable by toTrack), most played first. */
  topSongs: Item[];
  /** Up to 10 albums, by the summed plays of their songs counted. */
  topAlbums: Item[];
}

interface PlayedRow {
  Id: string;
  Type: string;
  RunTimeTicks?: number;
  SeriesId?: string;
  ParentIndexNumber?: number;
  AlbumId?: string;
  ArtistItems?: { Id: string; Name: string }[];
  AlbumArtists?: { Id: string; Name: string }[];
  UserData?: { PlayCount?: number; LastPlayedDate?: string; Played?: boolean };
}

/** Jellyfin dates carry 7 fractional digits ("…:00.0000000Z"); not every JS engine parses those. */
function jfTime(iso?: string): number | undefined {
  if (!iso) return undefined;
  const t = Date.parse(iso.replace(/(\.\d{3})\d+/, '$1'));
  return Number.isNaN(t) ? undefined : t;
}

export function recapStart(period: RecapPeriod, now = new Date()): Date | undefined {
  if (period === 'month') return new Date(now.getFullYear(), now.getMonth(), 1);
  if (period === 'year') return new Date(now.getFullYear(), 0, 1);
  return undefined;
}

const RECAP_PAGE = 500;
const RECAP_MAX_PAGES = 60; // 30,000 played items
const RECAP_PARALLEL = 4;

/**
 * Played items of the given types, newest play first, with a LastPlayedDate on or after `since`
 * (all played items when there is no `since`). Minimal answers: no images, no extra Fields.
 */
async function playedItems(types: string, since: Date | undefined): Promise<PlayedRow[]> {
  const { userId } = currentSession();
  const page = (start: number, total: boolean) =>
    call<{ Items: PlayedRow[]; TotalRecordCount?: number }>('/Items', {
      params: {
        userId, Recursive: true, IncludeItemTypes: types, Filters: 'IsPlayed', SortBy: 'DatePlayed', SortOrder: 'Descending',
        StartIndex: start, Limit: RECAP_PAGE, EnableImages: false, EnableUserData: true, EnableTotalRecordCount: total,
      },
    });
  const out: PlayedRow[] = [];
  const seen = new Set<string>();
  const add = (rows: PlayedRow[]) => {
    for (const r of rows) {
      const k = normId(r.Id);
      if (!seen.has(k)) { seen.add(k); out.push(r); }
    }
  };
  if (since) {
    // Newest first: stop at the first page that reaches back before the period.
    const from = since.getTime();
    for (let i = 0; i < RECAP_MAX_PAGES; i++) {
      const rows = (await page(i * RECAP_PAGE, false)).Items ?? [];
      add(rows.filter((r) => (jfTime(r.UserData?.LastPlayedDate) ?? 0) >= from));
      const last = jfTime(rows[rows.length - 1]?.UserData?.LastPlayedDate) ?? 0;
      if (rows.length < RECAP_PAGE || last < from) break;
    }
    return out;
  }
  const first = await page(0, true);
  add(first.Items ?? []);
  const total = Math.min(first.TotalRecordCount ?? 0, RECAP_PAGE * RECAP_MAX_PAGES);
  const starts: number[] = [];
  for (let s = RECAP_PAGE; s < total; s += RECAP_PAGE) starts.push(s);
  for (let i = 0; i < starts.length; i += RECAP_PARALLEL) {
    const pages = await Promise.all(starts.slice(i, i + RECAP_PARALLEL).map((s) => page(s, false)));
    for (const p of pages) add(p.Items ?? []);
  }
  return out;
}

/** GET /Items?Ids= in chunks (an id is 32 characters; 60 keeps the URL around 2 kB). Keeps `ids` order. */
async function itemsByIds<T extends { Id: string }>(ids: string[], params: Params): Promise<T[]> {
  if (!ids.length) return [];
  const { userId } = currentSession();
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += 60) chunks.push(ids.slice(i, i + 60));
  const results = await Promise.all(chunks.map((c) => call<{ Items: T[] }>('/Items', { params: { userId, Ids: c.join(','), EnableTotalRecordCount: false, ...params } })));
  const byId = new Map(results.flatMap((r) => r.Items ?? []).map((x) => [normId(x.Id), x]));
  return ids.map((id) => byId.get(normId(id))).filter((x): x is T => !!x);
}

function seasonsLabel(seasons: number[]): string | undefined {
  const s = [...new Set(seasons.filter((n) => n > 0))].sort((a, b) => a - b);
  if (!s.length) return undefined;
  return s.length === 1 ? `S${s[0]}` : `S${s[0]}–S${s[s.length - 1]}`;
}

function topCounts(names: string[], n: number) {
  const m = new Map<string, number>();
  for (const g of names) m.set(g, (m.get(g) ?? 0) + 1);
  return [...m].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).slice(0, n);
}

export const recap = {
  /**
   * Movies and TV for a period. Requests: played episodes+movies (1 per 500, newest first, stops at the
   * period start), then their series and movies by id (1 per 60 each, in parallel).
   */
  video: async (period: RecapPeriod, now = new Date()): Promise<VideoRecap> => {
    const since = recapStart(period, now);
    const rows = await playedItems('Episode,Movie', since);
    const episodes = rows.filter((r) => r.Type === 'Episode');
    const movieRows = rows.filter((r) => r.Type === 'Movie');
    const ticks = rows.reduce((a, r) => a + (r.RunTimeTicks ?? 0), 0);

    const bySeries = new Map<string, { n: number; seasons: number[]; last?: string; lastT: number }>();
    for (const e of episodes) {
      if (!e.SeriesId) continue;
      const k = normId(e.SeriesId);
      const s = bySeries.get(k) ?? { n: 0, seasons: [], lastT: -1 };
      s.n++;
      if (e.ParentIndexNumber !== undefined) s.seasons.push(e.ParentIndexNumber);
      const t = jfTime(e.UserData?.LastPlayedDate) ?? 0;
      if (t > s.lastT) { s.lastT = t; s.last = e.UserData?.LastPlayedDate; }
      bySeries.set(k, s);
    }
    const seriesIds = [...bySeries.keys()];
    const [series, movies] = await Promise.all([
      itemsByIds<VideoItem>(seriesIds, { Fields: `${VIDEO_FIELDS},RecursiveItemCount`, EnableUserData: true }),
      itemsByIds<VideoItem>(movieRows.map((m) => m.Id), { Fields: VIDEO_FIELDS, EnableUserData: true }),
    ]);

    const shows: RecapShow[] = series
      .map((sr) => {
        const s = bySeries.get(normId(sr.Id))!;
        const total = sr.RecursiveItemCount ?? 0;
        const watched = Math.max(0, Math.min(total, total - (sr.UserData?.UnplayedItemCount ?? total)));
        return {
          series: sr, watched, total, percent: total ? Math.round((watched / total) * 1000) / 10 : 0,
          inPeriod: s.n, seasonsLabel: seasonsLabel(s.seasons), lastPlayed: s.last, t: s.lastT,
        };
      })
      .sort((a, b) => b.t - a.t)
      .map(({ t: _t, ...show }) => show);

    return {
      period,
      since: since?.toISOString(),
      hours: ticks / TICKS_PER_SECOND / 3600,
      episodes: episodes.length,
      movies: movieRows.length,
      shows,
      moviesWatched: movies, // already newest first (rows order)
      topGenres: topCounts([...series, ...movies].flatMap((x) => [...new Set(x.Genres ?? [])]), 5),
    };
  },

  /**
   * Music for a period. Requests: played songs (1 per 500, newest first; all time reads every played
   * song, about 18 requests for 9,000), then the top songs, albums and artists by id (3, in parallel).
   */
  music: async (period: RecapPeriod, now = new Date()): Promise<MusicRecap> => {
    const since = recapStart(period, now);
    const songs = await playedItems('Audio', since);
    const plays = (r: PlayedRow) => Math.max(1, r.UserData?.PlayCount ?? 1);
    const ticks = songs.reduce((a, r) => a + (r.RunTimeTicks ?? 0) * (since ? 1 : plays(r)), 0);

    const artists = new Map<string, { id: string; name: string; plays: number }>();
    const albums = new Map<string, { id: string; plays: number }>();
    for (const r of songs) {
      const who = r.ArtistItems?.length ? r.ArtistItems : r.AlbumArtists ?? [];
      for (const a of new Map(who.map((x) => [normId(x.Id), x])).values()) {
        const k = normId(a.Id);
        const cur = artists.get(k) ?? { id: a.Id, name: a.Name, plays: 0 };
        cur.plays += plays(r);
        artists.set(k, cur);
      }
      if (r.AlbumId) {
        const k = normId(r.AlbumId);
        albums.set(k, { id: r.AlbumId, plays: (albums.get(k)?.plays ?? 0) + plays(r) });
      }
    }
    const byPlays = <T extends { plays: number }>(m: Map<string, T>) => [...m.values()].sort((a, b) => b.plays - a.plays).slice(0, 10);
    const topArtistRows = byPlays(artists);
    const topSongIds = [...songs].sort((a, b) => plays(b) - plays(a)).slice(0, 10).map((r) => r.Id);
    const [topSongs, topAlbums, artistItems] = await Promise.all([
      itemsByIds<Item>(topSongIds, { Fields: ITEM_FIELDS, EnableUserData: true }),
      itemsByIds<Item>(byPlays(albums).map((a) => a.id), { Fields: ITEM_FIELDS, EnableUserData: true }),
      // By id, artists outside the library folders are found too (LibraryManager.AddUserToQuery skips
      // the library-folder limit when Ids are given, 10.9.11 and 12.2). No tag = placeholder.
      itemsByIds<Item>(topArtistRows.map((a) => a.id), { EnableUserData: false }).catch(() => [] as Item[]),
    ]);
    const tagOf = new Map(artistItems.map((a) => [normId(a.Id), a.ImageTags?.Primary]));

    return {
      period,
      since: since?.toISOString(),
      minutes: Math.round(ticks / TICKS_PER_SECOND / 60),
      songs: songs.length,
      artists: artists.size,
      topArtists: topArtistRows.map((a) => ({ ...a, imageTag: tagOf.get(normId(a.id)) })),
      topSongs,
      topAlbums,
    };
  },
};

// ---------- Anime ----------

/** Hiragana or katakana (incl. halfwidth): only Japanese uses these. Kanji alone could be Chinese. */
const KANA = /[\u3040-\u30ff\u31f0-\u31ff\uff66-\uff9f]/;

/**
 * Why a title looks like anime, from Jellyfin's default TMDB metadata (checked in the 10.9.11 and 12.2
 * TMDB providers): keywords become Tags for movies and series unless "Exclude tags" is set in the TMDB
 * plugin; OriginalTitle is TMDB's original title/name; ProductionLocations is set for movies only;
 * OriginalLanguage only exists on 12.x.
 */
export function animeSignals(x: Pick<VideoItem, 'Type' | 'Genres' | 'Tags' | 'OriginalTitle' | 'OriginalLanguage' | 'ProductionLocations' | 'ProviderIds'>) {
  const animation = (x.Genres ?? []).some((g) => /^(animation|anime)$/i.test(g.trim()));
  const tag = (x.Tags ?? []).some((t) => /^anime$/i.test(t.trim()));
  const language = (x.OriginalLanguage ?? '').toLowerCase() === 'ja';
  const kana = KANA.test(x.OriginalTitle ?? '');
  const japan = (x.ProductionLocations ?? []).some((c) => /^japan$/i.test(c.trim()));
  const animeIds = !!(x.ProviderIds && Object.keys(x.ProviderIds).some((k) => /^(anidb|anilist|myanimelist|kitsu)$/i.test(k)));
  return { animation, tag, language, kana, japan, animeIds };
}

/**
 * Anime = tagged "anime" (or has an anime-database id from a plugin), or animated and Japanese
 * (original language ja, kana in the original title, or made in Japan). Japanese live action isn't
 * animated, so it stays out unless it is tagged anime.
 */
export function isAnime(x: Parameters<typeof animeSignals>[0]): boolean {
  const s = animeSignals(x);
  return s.tag || s.animeIds || (s.animation && (s.language || s.kana || s.japan));
}
