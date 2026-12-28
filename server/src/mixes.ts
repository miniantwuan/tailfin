// "Made for you": daily mixes and Discover, built per user from their own Jellyfin library.
//
// Everything is fetched as the user (their token), so it only ever uses music they can see.
// 1. Their listening: most played songs (UserData.PlayCount) and favorite songs.
// 2. Their top artists, grouped by genre into up to 3 daily mixes.
// 3. Each mix: songs by those artists (their most played first) plus songs by similar artists
//    they own (Last.fm "similar artists" when configured; otherwise the same genre).
// 4. Discover: songs they've never played, by artists like the ones they listen to.
// Mixes are cached per user per day, so they stay the same all day.
import { config } from './config.js';
import { db } from './db.js';
import { requestJson } from './http.js';
import type { TwuanflixUser } from './jellyfin.js';
import { albumCorrection, artistCorrection, correctedArtistFamily } from './genreCorrections.js';
import { familyByKey, familyKey, mainFamily } from './genres.js';
import { artistKey } from './lastfm.js';
import { rememberArtistMbids, similarArtists } from './similar.js';
import { albumFamilyNow, artistFamilyNow, lookUpGenres, releaseGroupOf, type BookAlbum, type BookArtist } from './genreBook.js';
import { isAliasName, knownArtists, makeArtistResolver, plainResolver, type ArtistResolver } from './names.js';
import { isLiveAlbum, isLiveTitle } from './live.js';
import { smoothOrder, soundOf } from './sound.js';
import { choiceRows, resolveArtistRows, tasteFromRows } from './taste.js';
import { artistMbidOf, normId, type Taste, type TasteTrack } from './tasteRules.js';

/** The BaseItemDto fields the app needs to play and show a song. */
export interface MixTrack {
  Id: string;
  Name: string;
  Type: 'Audio';
  Album?: string;
  AlbumId?: string;
  AlbumPrimaryImageTag?: string;
  ImageTags?: Record<string, string>;
  AlbumArtist?: string;
  Artists?: string[];
  ArtistItems?: { Name: string; Id: string }[];
  RunTimeTicks?: number;
  Genres?: string[];
  IndexNumber?: number;
  ParentIndexNumber?: number;
  /** Only with Fields=ProviderIds: MusicBrainzRecording etc. (Your music taste matches songs by it). */
  ProviderIds?: Record<string, string>;
  UserData?: { IsFavorite?: boolean; PlayCount?: number; Played?: boolean };
}

export interface Mix {
  id: string; // daily-1, daily-2, daily-3, discover
  title: string;
  subtitle: string;
  tracks: MixTrack[];
}

export interface MixesResponse {
  mixes: Mix[];
  day: string;
  /** True when Last.fm similarity was used; false = genre-based fallback. */
  similarity: boolean;
}

const MIX_LENGTH = 50;
const DISCOVER_LENGTH = 30;
const MAX_PER_ARTIST = 6;
const MAX_MIXES = 3;
const SIMILAR_PER_MIX = 8;
// AlbumPrimaryImageTag isn't a Fields value; Jellyfin always returns it for songs. Genres must be asked
// for; ProviderIds too (the MusicBrainz recording id that Your music taste matches disliked songs by).
const FIELDS = 'Genres,ProviderIds';
const SONGS_PER_ARTIST = 60;
// How many of a person's most-played artists seed mixes and the DJ.
const TOP_ARTISTS = 25;
const ALBUM_PAGE = 500;

const today = () => new Date().toISOString().slice(0, 10);

/** Small deterministic random generator, so a user's mixes are stable for the day. */
function seededRandom(seed: string) {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296;
  };
}

function shuffle<T>(list: T[], rand: () => number): T[] {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * The song's main artist. Jellyfin 10.11 builds ArtistItems in database order, not tag order, so the
 * first name in Artists (tag order) decides. With the library's resolver (listeningProfile().resolver),
 * a combined credit ("2Pac / Above The Law") counts as its first known artist (names.ts).
 */
export const primaryArtist = (t: Pick<MixTrack, 'Artists' | 'ArtistItems'>, resolver: ArtistResolver = plainResolver) => resolver.mainOf(t);
export const plays = (t: MixTrack) => t.UserData?.PlayCount ?? 0;

const INTERLUDE_TITLE = /\b(interlude|intro|outro|skit|prelude|segue|reprise)\b/i;
const TICKS_PER_SECOND = 10_000_000;

/**
 * Short in-between tracks (interludes, intros, outros, skits) that make sense inside their album but
 * not in a mix: anything under a minute, or with such a title and under 2.5 minutes (so a real song
 * called "Intro" still counts). Songs with no length are kept.
 */
export function isInterlude(t: Pick<MixTrack, 'Name' | 'RunTimeTicks'>): boolean {
  if (!t.RunTimeTicks) return false;
  const seconds = t.RunTimeTicks / TICKS_PER_SECOND;
  return seconds < 60 || (seconds < 150 && INTERLUDE_TITLE.test(t.Name));
}

/** A song's sound (if the analyser measured it), for ordering. */
export const soundOfTrack = (t: MixTrack) =>
  soundOf({ title: t.Name, album: t.Album, albumArtist: t.AlbumArtist, artist: t.Artists?.[0] ?? primaryArtist(t)?.Name });

/**
 * Orders a mix so each song sounds like the one before (when songs have been analysed); otherwise
 * the usual shuffle with artists spread out.
 */
export function flowOrder(tracks: MixTrack[], rand: () => number, resolver: ArtistResolver = plainResolver): MixTrack[] {
  const items = tracks.map((t) => ({ t, artist: artistKey(primaryArtist(t, resolver)?.Name ?? t.Artists?.[0] ?? ''), sound: soundOfTrack(t) }));
  return smoothOrder(items, { rand })?.map((x) => x.t) ?? spreadArtists(shuffle(tracks, rand), resolver);
}

/**
 * Songs that belong inside their album but not in mixes, the DJ or radio: interludes and live
 * recordings (live song titles, or songs from live albums). Asked for by the owner, 2026-11-16.
 */
export const notForMixes = (t: Pick<MixTrack, 'Name' | 'RunTimeTicks' | 'Album'>) => isInterlude(t) || isLiveTitle(t.Name) || isLiveAlbum(t.Album);

/** Re-orders so the same artist never plays twice in a row (when there's any other choice). */
export function spreadArtists(tracks: MixTrack[], resolver: ArtistResolver = plainResolver): MixTrack[] {
  const left = [...tracks];
  const out: MixTrack[] = [];
  while (left.length) {
    const last = out.length ? primaryArtist(out[out.length - 1], resolver)?.Id : undefined;
    const i = left.findIndex((t) => primaryArtist(t, resolver)?.Id !== last);
    out.push(...left.splice(i === -1 ? 0 : i, 1));
  }
  return out;
}

/** At most `max` songs per artist, keeping the order given. */
function capPerArtist(tracks: MixTrack[], max: number, resolver: ArtistResolver = plainResolver): MixTrack[] {
  const count = new Map<string, number>();
  return tracks.filter((t) => {
    const id = primaryArtist(t, resolver)?.Id ?? t.Id;
    const n = count.get(id) ?? 0;
    if (n >= max) return false;
    count.set(id, n + 1);
    return true;
  });
}

/** Jellyfin requests as this user (their own token and library). */
export function jellyfin(user: TwuanflixUser) {
  const headers = { Authorization: `MediaBrowser Token="${user.token}"` };
  return async <T>(path: string, params: Record<string, string>): Promise<T> => {
    const qs = new URLSearchParams({ userId: user.id, EnableTotalRecordCount: 'false', ...params });
    return requestJson<T>('Jellyfin', `${config.jellyfinUrl}${path}?${qs}`, { headers });
  };
}

export interface TopArtist {
  id: string;
  name: string;
  /** From plays and favorites. */
  score: number;
  genres: Map<string, number>;
  /** Your music taste: about 2 for More (artist or family), else 1. */
  boost?: number;
}

/**
 * Their main genre family (Metal, Rock, Hip-Hop…, see genres.ts): the family most of their songs by
 * this artist fall in, or 'other'. Families rather than exact tags, because beets tags are so
 * specific that two artists rarely share one exactly.
 */
export function mainGenre(a: { name?: string; genres: Map<string, number> }): string {
  // The owner's genre correction for the artist comes first (genreCorrections.ts).
  const corrected = artistCorrection(a.name);
  if (corrected) return corrected.key;
  const families = new Map<string, number>();
  for (const [g, n] of a.genres) {
    const f = familyKey(g);
    if (f !== 'other') families.set(f, (families.get(f) ?? 0) + n);
  }
  return [...families.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] ?? 'other';
}

/** An artist in the library, with their genre families (from their own albums' genres). */
export interface LibraryArtist {
  Id: string;
  Name: string;
  families: Set<string>;
  /** MusicBrainz artist id (from /Artists with Fields=ProviderIds), when tagged. */
  mbid?: string;
  /** Primary image tag (from /Artists), for pictures. */
  imageTag?: string;
  /** Jellyfin ids of the owner's aliases for this artist ("'N Sync" for *NSYNC), for ArtistIds. */
  otherIds?: string[];
}

/** What listeningProfile returns: shared by the DJ, daily mixes, Discover and Your music taste. */
export type ListeningProfile = Awaited<ReturnType<typeof listeningProfile>>;

/**
 * What this person listens to: their top artists (play counts plus favourites), every artist in the
 * library with their genre families, a song query helper, and their music taste applied:
 * - `rawTop`: the top 25 from plays and favorites alone (Your music taste page shows this list);
 * - `top`: what the DJ and mixes start from: disliked artists (or families, unless the artist is on
 *   More) dropped first, More artists and families scored about 2x, and More artists not yet played
 *   added, so they come up too;
 * - `allowed(song)`: false for a disliked song, or a song whose main artist is left out (guest spots
 *   don't count);
 * - `keep(song, rng)`: `allowed`, and a Less song, artist or family kept about half the time;
 * - `resolver`: the song's main artist and combined names ("2Pac / Above The Law" → 2Pac), against the
 *   library's artists (album artists, plus single-name track artists; names.ts makeArtistResolver);
 * - `combined`: artist entries Jellyfin lists whose name is a combination of library artists, with the
 *   main one (they aren't shown on Your music taste; Shuffle all's filter needs their ids and names).
 */
export async function listeningProfile(user: TwuanflixUser, opts: { playedLimit?: number; favoritesLimit?: number } = {}) {
  const get = jellyfin(user);
  const songs = (params: Record<string, string>) =>
    get<{ Items?: MixTrack[] }>('/Items', {
      IncludeItemTypes: 'Audio',
      Recursive: 'true',
      Fields: FIELDS,
      EnableUserData: 'true',
      ...params,
    }).then((r) => r.Items ?? []);

  type AlbumRow = { Id?: string; Name?: string; Genres?: string[]; AlbumArtists?: { Id: string; Name: string }[]; ProviderIds?: Record<string, string> };
  const albumPage = (start: number) =>
    get<{ Items?: AlbumRow[]; TotalRecordCount?: number }>('/Items', {
      IncludeItemTypes: 'MusicAlbum',
      Recursive: 'true',
      Fields: 'Genres,ProviderIds',
      EnableUserData: 'false',
      EnableImages: 'false',
      StartIndex: String(start),
      Limit: String(ALBUM_PAGE),
      EnableTotalRecordCount: start === 0 ? 'true' : 'false',
    });
  /** Every album's genres, a few pages at a time (about 2 requests for a large library). */
  async function allAlbums(): Promise<AlbumRow[]> {
    const first = await albumPage(0);
    const rows = [...(first.Items ?? [])];
    const total = first.TotalRecordCount ?? rows.length;
    for (let start = ALBUM_PAGE; start < total; start += ALBUM_PAGE * 4) {
      const pages = await Promise.all([0, 1, 2, 3].map((k) => start + k * ALBUM_PAGE).filter((n) => n < total).map(albumPage));
      for (const p of pages) rows.push(...(p.Items ?? []));
    }
    return rows;
  }

  const [played, favorites, albums, artistsRes] = await Promise.all([
    songs({ Filters: 'IsPlayed', SortBy: 'PlayCount,DatePlayed', SortOrder: 'Descending', Limit: String(opts.playedLimit ?? 400) }),
    songs({ Filters: 'IsFavorite', Limit: String(opts.favoritesLimit ?? 300) }),
    // Each artist's genre families come from their own albums (not guest spots), so mixes and the DJ
    // can reach any artist in a family, not only the person's top artists. Album genres follow the
    // beets tags after "Replace all metadata".
    allAlbums().catch(() => [] as AlbumRow[]),
    // Every artist (track artists included): to match Last.fm's names to the library, and for Your
    // music taste (MusicBrainz ids to find a renamed artist again, pictures, the artist search).
    get<{ Items?: { Id: string; Name: string; ProviderIds?: Record<string, string>; ImageTags?: Record<string, string> }[] }>('/Artists', {
      Fields: 'ProviderIds',
      EnableUserData: 'false',
      EnableImages: 'true',
      ImageTypeLimit: '1',
      EnableImageTypes: 'Primary',
    }).catch(() => ({ Items: [] as { Id: string; Name: string; ProviderIds?: Record<string, string>; ImageTags?: Record<string, string> }[] })),
  ]);
  // The library's artists are its album artists (every name an album lists), each with one family from
  // all their own albums' tags together (as Library's Genres does).
  const albumTags = new Map<string, { Id: string; Name: string; lists: string[][] }>();
  /** Jellyfin artist entries under one of the owner's aliases, by id (album and track artists). */
  const aliasItems = new Map<string, { Id: string; Name: string }>();
  for (const al of albums) {
    for (const a of al.AlbumArtists ?? []) {
      // "Various Artists" carries every genre; it isn't an artist to play.
      if (!a?.Id || !a.Name || /^various artists$/i.test(a.Name)) continue;
      const key = artistKey(a.Name);
      if (isAliasName(a.Name)) aliasItems.set(normId(a.Id), a);
      const cur = albumTags.get(key) ?? { Id: a.Id, Name: a.Name, lists: [] };
      // The owner's aliases ("'N Sync") share their canonical artist's entry, under the canonical name.
      if (isAliasName(cur.Name) && !isAliasName(a.Name)) Object.assign(cur, { Id: a.Id, Name: a.Name });
      if (al.Genres?.length) cur.lists.push(al.Genres);
      albumTags.set(key, cur);
    }
  }
  // Known artists (names.ts knownArtists): album artists, except collaboration credits whose first part
  // is an artist here ("Willie Nelson & Merle Haggard" is Willie Nelson's album), plus single-name track
  // artists from /Artists (Jellyfin's Artist values: guest spots, compilation tracks). Names with a
  // separator ("2Pac / Above The Law") count as the known artists inside them, not as artists of their own.
  // A collaboration album's genres count toward its first artist.
  // If the album list couldn't be read at all, every /Artists name counts as an artist, as before.
  const trackArtists = (artistsRes.Items ?? []).filter((a) => a?.Name && !/^various artists$/i.test(a.Name));
  const trackByKey = new Map<string, (typeof trackArtists)[number]>();
  for (const a of trackArtists) {
    const key = artistKey(a.Name);
    if (isAliasName(a.Name)) aliasItems.set(normId(a.Id), a);
    const cur = trackByKey.get(key);
    if (!cur || (isAliasName(cur.Name) && !isAliasName(a.Name))) trackByKey.set(key, a);
  }
  const { known, collabs } = knownArtists([...albumTags.values()], trackArtists);
  const collabLists = new Map<string, string[][]>();
  for (const [key, lead] of collabs) collabLists.set(lead, [...(collabLists.get(lead) ?? []), ...(albumTags.get(key)?.lists ?? [])]);
  const libraryArtists = new Map<string, LibraryArtist>();
  const multi = new Map<string, { Id: string; Name: string }>();
  if (!known.size) {
    for (const a of trackArtists) {
      const fam = correctedArtistFamily(a.Name, []).key;
      libraryArtists.set(artistKey(a.Name), { Id: a.Id, Name: a.Name, families: new Set(fam === 'other' ? [] : [fam]), mbid: artistMbidOf(a), imageTag: a.ImageTags?.Primary });
    }
  } else {
    for (const [key, a] of known) {
      const lists = [...(albumTags.get(key)?.lists ?? []), ...(collabLists.get(key) ?? [])];
      const fam = correctedArtistFamily(a.Name, lists).key;
      const track = trackByKey.get(key);
      libraryArtists.set(key, {
        Id: a.Id,
        Name: a.Name,
        families: new Set(fam === 'other' ? [] : [fam]),
        ...(track ? { mbid: artistMbidOf(track), imageTag: track.ImageTags?.Primary } : {}),
      });
    }
    for (const key of collabs.keys()) multi.set(key, albumTags.get(key)!);
    for (const [key, a] of trackByKey) if (!libraryArtists.has(key) && !multi.has(key)) multi.set(key, a);
  }
  // An alias's own entries play and filter as their canonical artist: its ids go with the artist's
  // (songs by ArtistIds) and into `combined` (Shuffle all's filter).
  for (const a of aliasItems.values()) {
    const lib = libraryArtists.get(artistKey(a.Name));
    if (!lib || normId(lib.Id) === normId(a.Id)) continue;
    lib.otherIds = [...(lib.otherIds ?? []), a.Id];
  }
  const resolver = makeArtistResolver(libraryArtists);
  const combined: { Id: string; Name: string; main: string }[] = [];
  for (const a of aliasItems.values()) {
    const lib = libraryArtists.get(artistKey(a.Name));
    if (lib && normId(lib.Id) !== normId(a.Id)) combined.push({ Id: a.Id, Name: a.Name, main: artistKey(a.Name) });
  }
  for (const a of multi.values()) {
    const main = resolver.mainKeyOf(a.Name);
    if (main) combined.push({ Id: a.Id, Name: a.Name, main });
  }

  // Artists with no MusicBrainz id of their own (Jellyfin's MusicBrainz lookup didn't run or found
  // nothing) get it from their songs' tags: MUSICBRAINZ_ARTISTID's first id is the first of Artists,
  // so only when that credit is the artist's own name (not a combined one).
  for (const t of [...played, ...favorites]) {
    const lib = libraryArtists.get(artistKey(t.Artists?.[0] ?? ''));
    if (lib && !lib.mbid) lib.mbid = artistMbidOf(t);
  }

  rememberArtistMbids(libraryArtists.values());

  // ---- Genre families (genreBook.ts, the one place that decides them) ----
  // Each artist's main family: the owner's correction, else their albums' tags, else online genres
  // (owner, Dec 18: Key Glock and Yung Gravy, whose albums beets left untagged, opened a set with Hip-Hop
  // disliked). Then each album's own family, where it differs from its artist's and MusicBrainz agrees
  // (blackbear's punk album); the artist joins that family too, as a second one.
  const bookArtists = new Map<string, BookArtist>();
  for (const [key, a] of libraryArtists) {
    bookArtists.set(key, { name: a.Name, mbid: a.mbid, tagLists: [...(albumTags.get(key)?.lists ?? []), ...(collabLists.get(key) ?? [])] });
  }
  const bookAlbums: { id: string; key: string; album: BookAlbum }[] = [];
  for (const al of albums) {
    const a = al.AlbumArtists?.[0];
    if (!al.Id || !al.Name || !a?.Name || /^various artists$/i.test(a.Name)) continue;
    const key = collabs.get(artistKey(a.Name)) ?? artistKey(a.Name);
    if (!libraryArtists.has(key)) continue;
    bookAlbums.push({ id: normId(al.Id), key, album: { artist: a.Name, name: al.Name, tags: al.Genres ?? [], releaseGroup: releaseGroupOf(al.ProviderIds) } });
  }
  await lookUpGenres({
    artists: [...bookArtists.values()],
    albums: bookAlbums.map((b) => ({ album: b.album, artistFam: artistFamilyNow(bookArtists.get(b.key)!) })),
  });
  for (const [key, a] of libraryArtists) {
    const fam = artistFamilyNow(bookArtists.get(key)!).key;
    a.families = new Set(fam === 'other' ? [] : [fam]);
  }
  /** normId(album id) → that album's own family (only where it differs from its artist's), with its artist's key. */
  const albumFams = new Map<string, { key: string; fam: string }>();
  for (const b of bookAlbums) {
    const lib = libraryArtists.get(b.key)!;
    const main = [...lib.families][0];
    if (!main) continue;
    const fam = albumFamilyNow(b.album, familyByKey(main)).key;
    if (fam === 'other' || fam === main) continue;
    albumFams.set(b.id, { key: b.key, fam });
    lib.families.add(fam);
  }

  // ---- Your music taste ----
  const rows = choiceRows(user.id);
  const hiddenChoices = resolveArtistRows(rows, libraryArtists, resolver);
  const taste: Taste = tasteFromRows(rows, resolver);
  /**
   * An artist's main family, or for a song the family that song counts in: the owner's correction for
   * the song's album, else its album's own family (genreBook.ts), else the artist's main family; else
   * (track-only artists) from this song's tags.
   */
  const familyOfArtist = (key: string, t?: Pick<TasteTrack, 'Genres' | 'Album' | 'AlbumId'>): string | undefined => {
    const lib = libraryArtists.get(key);
    const forAlbum = t?.Album ? albumCorrection(lib?.Name ?? key, t.Album) : undefined;
    if (forAlbum) return forAlbum.key;
    const own = t?.AlbumId ? albumFams.get(normId(t.AlbumId)) : undefined;
    if (own && own.key === key) return own.fam;
    const fromLib = lib?.families;
    if (fromLib?.size) return [...fromLib][0];
    const corrected = artistCorrection(lib?.Name ?? key);
    if (corrected) return corrected.key;
    return t?.Genres?.length ? mainFamily(t.Genres).key : undefined;
  };
  const allowed = (t: MixTrack) => taste.allowsTrack(t, familyOfArtist);
  /** `allowed`, and Less (song, artist or family) kept about half the time (DJ.lessWeight as the chance). */
  const keep = (t: MixTrack, rng: () => number) => taste.keepTrack(t, familyOfArtist, rng);

  // ---- Their top artists ----
  const score = new Map<string, TopArtist>();
  const credit = (t: MixTrack, weight: number) => {
    const a = primaryArtist(t, resolver);
    if (!a?.Id) return;
    const s = score.get(a.Id) ?? { id: a.Id, name: a.Name, score: 0, genres: new Map() };
    s.score += weight;
    // Case-insensitive, so "Rock" and "rock" count as one genre.
    for (const g of t.Genres ?? []) s.genres.set(g.trim().toLowerCase(), (s.genres.get(g.trim().toLowerCase()) ?? 0) + 1);
    score.set(a.Id, s);
  };
  for (const t of played) credit(t, Math.min(plays(t), 50));
  for (const t of favorites) credit(t, 5);
  const scored = [...score.values()].sort((a, b) => b.score - a.score);
  // The page's list holds real artists only (combined credits count as their main artist above).
  const rawTop = scored.filter((a) => libraryArtists.has(artistKey(a.name))).slice(0, TOP_ARTISTS);

  // What the DJ and mixes start from: left-out artists dropped first, More about 2x.
  const familyOfTop = (a: TopArtist) => familyOfArtist(artistKey(a.name)) ?? (mainGenre(a) === 'other' ? undefined : mainGenre(a));
  const kept: TopArtist[] = [];
  for (const a of scored) {
    const boost = taste.weightOf(artistKey(a.name), familyOfTop(a));
    if (boost > 0) kept.push({ ...a, boost });
  }
  // Artists on More they haven't played yet join in, scored like a typical favourite.
  const typical = rawTop.length ? rawTop[Math.floor(rawTop.length / 2)].score : 1;
  for (const row of taste.rows) {
    if (row.kind !== 'artist' || row.value !== 'more' || hiddenChoices.has(row.id)) continue;
    const lib = libraryArtists.get(row.key);
    if (!lib || kept.some((a) => artistKey(a.name) === row.key)) continue;
    const fam = [...lib.families][0];
    const genres = new Map<string, number>(fam ? [[familyByKey(fam)?.name ?? fam, 1]] : []);
    kept.push({ id: lib.Id, name: lib.Name, score: typical, genres, boost: taste.weightOf(row.key, fam) });
  }
  const top = kept.sort((a, b) => b.score * (b.boost ?? 1) - a.score * (a.boost ?? 1)).slice(0, TOP_ARTISTS);
  /** An artist's Jellyfin ids for ArtistIds: theirs, plus their aliases' entries ("'N Sync" with *NSYNC). */
  const artistIdsOf = (a: { Id: string; Name: string }) => {
    const lib = libraryArtists.get(artistKey(a.Name));
    return [...new Set([a.Id, ...(lib ? [lib.Id, ...(lib.otherIds ?? [])] : [])])].join(',');
  };
  return { songs, top, rawTop, libraryArtists, combined, resolver, taste, hiddenChoices, familyOfArtist, allowed, keep, played, favorites, artistIdsOf };
}

export async function buildMixes(user: TwuanflixUser): Promise<MixesResponse> {
  const { songs, top, libraryArtists, taste, familyOfArtist, keep, resolver, artistIdsOf } = await listeningProfile(user);
  const artistAllowed = (name: string) => taste.allowsArtist(artistKey(name), familyOfArtist(artistKey(name)));

  const day = today();
  const rand = seededRandom(`${user.id}:${day}`);
  // Mixes and Discover never start from a Less (or disliked) artist or family; Less ones can still
  // come in as similar artists, about half as often (keep()).
  const seedArtists = top.filter((a) => (a.boost ?? 1) >= 1);
  if (!seedArtists.length) return { mixes: [], day, similarity: false };

  // ---- Group into up to 3 mixes by each artist's main genre ----
  const byGenre = new Map<string, typeof top>();
  for (const a of seedArtists) byGenre.set(mainGenre(a), [...(byGenre.get(mainGenre(a)) ?? []), a]);
  // Biggest first; More counts about double, so mixes start from it more often.
  const weight = (g: typeof top) => g.reduce((n, a) => n + a.score * (a.boost ?? 1), 0);
  let groups = [...byGenre.values()].sort((x, y) => weight(y) - weight(x));
  // Everything in one genre (or tiny groups): split the top artists instead, so there's variety.
  if (groups.length < 2 && seedArtists.length >= 4) {
    const n = Math.min(MAX_MIXES, Math.floor(seedArtists.length / 2));
    groups = Array.from({ length: n }, (_, i) => seedArtists.filter((_, j) => j % n === i));
  }
  groups = groups.slice(0, MAX_MIXES);

  // ---- Similar artists the user owns ----
  // By name, since a duplicate artist entry can have a different id in /Artists than on songs.
  const seedKeys = new Set(top.map((a) => artistKey(a.name)));
  let usedSimilarity = false;
  async function similarOwned(seeds: typeof top): Promise<{ Id: string; Name: string }[]> {
    const tally = new Map<string, { artist: { Id: string; Name: string }; match: number }>();
    for (const seed of seeds.slice(0, 4)) {
      for (const s of await similarArtists(seed.name, libraryArtists.get(artistKey(seed.name))?.mbid)) {
        const owned = libraryArtists.get(artistKey(s.name));
        if (!owned || seedKeys.has(artistKey(owned.Name)) || !artistAllowed(owned.Name)) continue;
        usedSimilarity = true;
        const cur = tally.get(owned.Id) ?? { artist: owned, match: 0 };
        cur.match += s.match;
        tally.set(owned.Id, cur);
      }
    }
    return [...tally.values()].sort((a, b) => b.match - a.match).map((x) => x.artist);
  }

  const mixes: Mix[] = [];
  const discoverPool: MixTrack[] = [];
  const usedInMixes = new Set<string>();

  for (const seeds of groups) {
    let similar = (await similarOwned(seeds)).slice(0, SIMILAR_PER_MIX);
    // Too few from Last.fm (or none): other artists in the same family, from the whole library (in
    // a different order each day), so a mix isn't just the same handful of favourites.
    if (similar.length < SIMILAR_PER_MIX) {
      const family = mainGenre(seeds[0]);
      const taken = new Set([...seeds.map((a) => artistKey(a.name)), ...similar.map((a) => artistKey(a.Name))]);
      const sameFamily = shuffle(
        [...libraryArtists.values()].filter((a) => a.families.has(family) && !taken.has(artistKey(a.Name)) && artistAllowed(a.Name)),
        rand,
      );
      similar = [...similar, ...sameFamily].slice(0, SIMILAR_PER_MIX);
    }
    const ids = [...seeds.map((a) => artistIdsOf({ Id: a.id, Name: a.name })), ...similar.map((a) => artistIdsOf(a))];
    // By name: with duplicate artist entries, song ArtistItems ids can differ from /Artists ids.
    const keySet = new Set([...seeds.map((a) => artistKey(a.name)), ...similar.map((a) => artistKey(a.Name))]);
    // One request per artist, most played first, so every artist is represented: a single request
    // comes back in name order and a cap would cut big catalogues off alphabetically.
    // ArtistIds also matches album artists (compilations, features), so keep only songs where the
    // artist is actually on the track.
    const perArtist = await Promise.all(
      ids.map((id) =>
        songs({ ArtistIds: id, SortBy: 'PlayCount,SortName', SortOrder: 'Descending', Limit: String(SONGS_PER_ARTIST) }).catch(() => []),
      ),
    );
    const seenSong = new Set<string>();
    const pool = perArtist.flat().filter((t) => {
      if (seenSong.has(t.Id) || notForMixes(t) || !t.ArtistItems?.some((a) => keySet.has(artistKey(a.Name)) || resolver.keysOf(a.Name).some((k) => keySet.has(k))) || !keep(t, rand)) return false;
      seenSong.add(t.Id);
      return true;
    });
    const seedSet = new Set(seeds.map((a) => a.id));

    // About 40% familiar (their most played by these artists), 60% the rest, shuffled.
    const fromSeeds = pool.filter((t) => seedSet.has(primaryArtist(t, resolver)?.Id ?? ''));
    const familiar = [...fromSeeds].sort((a, b) => plays(b) - plays(a)).slice(0, Math.round(MIX_LENGTH * 0.4));
    const familiarIds = new Set(familiar.map((t) => t.Id));
    const rest = shuffle(pool.filter((t) => !familiarIds.has(t.Id)), rand);
    const picked = capPerArtist([...familiar, ...rest], MAX_PER_ARTIST, resolver).slice(0, MIX_LENGTH);
    if (picked.length < 10) continue; // too thin to be worth showing

    const names = [...seeds.slice(0, 2).map((a) => a.name), ...similar.slice(0, 1).map((a) => a.Name)];
    mixes.push({
      id: `daily-${mixes.length + 1}`,
      title: `Daily mix ${mixes.length + 1}`,
      subtitle: `${names.join(', ')} and more`,
      tracks: flowOrder(picked, rand, resolver),
    });
    picked.forEach((t) => usedInMixes.add(t.Id));
    discoverPool.push(...pool.filter((t) => !t.UserData?.Played && plays(t) === 0 && !seedSet.has(primaryArtist(t, resolver)?.Id ?? '')));
    // Never-played songs by their own top artists count too (deep cuts).
    discoverPool.push(...fromSeeds.filter((t) => !t.UserData?.Played && plays(t) === 0));
  }

  // ---- Discover ----
  const seen = new Set<string>();
  const fresh = shuffle(discoverPool, rand).filter((t) => {
    if (seen.has(t.Id) || usedInMixes.has(t.Id)) return false;
    seen.add(t.Id);
    return true;
  });
  const discover = flowOrder(capPerArtist(fresh, 2, resolver).slice(0, DISCOVER_LENGTH), rand, resolver);
  if (discover.length >= 10) {
    mixes.push({ id: 'discover', title: 'Discover', subtitle: "Songs in your library you haven't played yet", tracks: discover });
  }

  return { mixes, day, similarity: usedSimilarity };
}

/** Today's mixes for this user, built once a day (or again when `refresh` is set). */
export async function mixesFor(user: TwuanflixUser, refresh = false): Promise<MixesResponse> {
  const day = today();
  if (!refresh) {
    const row = db.prepare('SELECT json FROM daily_mixes WHERE user_id = ? AND day = ?').get(user.id, day) as
      | { json: string }
      | undefined;
    if (row) return JSON.parse(row.json);
  }
  const result = await buildMixes(user);
  db.prepare(
    `INSERT INTO daily_mixes (user_id, day, json) VALUES (?, ?, ?)
     ON CONFLICT(user_id, day) DO UPDATE SET json = excluded.json`,
  ).run(user.id, day, JSON.stringify(result));
  // Keep only today's rows.
  db.prepare('DELETE FROM daily_mixes WHERE day < ?').run(day);
  return result;
}
