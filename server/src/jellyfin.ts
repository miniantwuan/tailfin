import { config } from './config.js';
import { requestJson, UpstreamError } from './http.js';

export interface TwuanflixUser {
  id: string; // Jellyfin user id, lowercase, no dashes
  name: string;
  isAdmin: boolean;
  token: string;
}

interface JellyfinUserDto {
  Id: string;
  Name: string;
  Policy?: { IsAdministrator?: boolean };
}

export const normalizeId = (id: string) => id.replace(/-/g, '').toLowerCase();

// Cache verified tokens briefly so every request doesn't hit Jellyfin.
const cache = new Map<string, { user: TwuanflixUser; expires: number }>();
const CACHE_MS = 5 * 60 * 1000;

/** Checks a Jellyfin access token by asking Jellyfin who it belongs to. */
export async function verifyToken(token: string): Promise<TwuanflixUser | null> {
  const hit = cache.get(token);
  if (hit && hit.expires > Date.now()) return hit.user;

  try {
    const dto = await requestJson<JellyfinUserDto>('Jellyfin', `${config.jellyfinUrl}/Users/Me`, {
      headers: { Authorization: `MediaBrowser Token="${token}"` },
    });
    const user: TwuanflixUser = {
      id: normalizeId(dto.Id),
      name: dto.Name,
      isAdmin: Boolean(dto.Policy?.IsAdministrator),
      token,
    };
    cache.set(token, { user, expires: Date.now() + CACHE_MS });
    return user;
  } catch (err) {
    if (err instanceof UpstreamError && (err.status === 401 || err.status === 403)) return null;
    throw err;
  }
}

export interface LibraryHit {
  id: string;
  name: string;
  type: string;
  year?: number;
  artist?: string;
  imageTag?: string;
}

interface SearchItemDto {
  Id: string;
  Name: string;
  Type: string;
  ProductionYear?: number;
  Album?: string;
  AlbumArtist?: string;
  Artists?: string[];
  AlbumArtists?: { Name?: string }[];
  ArtistItems?: { Name?: string }[];
  ImageTags?: { Primary?: string };
}

// ---- Search text helpers ----
// Jellyfin's searchTerm is a case- and accent-insensitive "contains" on the item's
// own Name (or OriginalTitle) only. It ignores punctuation differences ("mr brightside"
// does not match "Mr. Brightside") and, from 10.10 on, never looks at artist names.
// So multi-word queries get a second pass: search by single words, then match all
// the words locally against title + artist + album.

/** Lowercase, no accents, no apostrophes, other punctuation turned into spaces. */
export function foldText(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/['‘’ʼ`´]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** iOS keyboards type curly quotes; Jellyfin 10.11 no longer folds them, so send straight ones. */
export const straightenQuotes = (s: string) =>
  s.replace(/[‘’‛′`´]/g, "'").replace(/[“”„″]/g, '"').replace(/[–—―]/g, '-');

const STOPWORDS = new Set(['the', 'a', 'an', 'by', 'feat', 'ft', 'featuring', 'and', 'of', 'with']);

/** The words that every match has to contain (each as the start of some word). */
export function requiredWords(q: string): string[] {
  const words = foldText(q).split(' ').filter(Boolean);
  const kept = words.filter((w) => !STOPWORDS.has(w));
  return kept.length ? kept : words;
}

/** Up to `max` single words to send as searchTerm, longest (most selective) first. */
export function wordSearchTerms(q: string, max = 3): string[] {
  const seen = new Set<string>();
  const out: { raw: string; len: number }[] = [];
  for (const w of straightenQuotes(q).split(/\s+/)) {
    const raw = w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    const key = foldText(raw);
    if (key.length < 2 || STOPWORDS.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push({ raw, len: key.length });
  }
  return out
    .sort((a, b) => b.len - a.len)
    .slice(0, max)
    .map((w) => w.raw);
}

function haystack(i: SearchItemDto): string[] {
  const parts = [i.Name, i.Album, i.AlbumArtist, ...(i.Artists ?? []), ...(i.AlbumArtists ?? []).map((a) => a.Name), ...(i.ArtistItems ?? []).map((a) => a.Name)];
  return foldText(parts.filter(Boolean).join(' ')).split(' ');
}

/** True when every query word starts some word of the title/artist/album ("killer" matches "Killers"). */
export function matchesAllWords(i: SearchItemDto, words: string[]): boolean {
  const hay = haystack(i);
  return words.every((w) => hay.some((h) => h.startsWith(w)));
}

// Per-type limits, so a pile of song matches can't crowd out artists and albums.
const LIMITS = { artists: 8, albums: 12, songs: 25, playlists: 6, video: 10, wordPass: 100, wordMatches: 25 };

/**
 * Searches the user's own Jellyfin library (as the user, so it respects their permissions).
 *
 * Round 1 (5 requests in parallel): artists via /Artists (what jellyfin-web uses; /Items with
 * MusicArtist misses artists that only exist as metadata), then albums, songs, playlists and
 * movies/series via /Items, each with its own limit.
 * Round 2 (only for multi-word queries with fewer than 5 song hits; up to 3 more requests in
 * parallel): songs and albums for each of the 3 longest words, kept only if title + artist +
 * album contain every word. This finds "mr brightside killers" and "the killers mr brightside".
 * Results: artists, albums, songs, playlists, movies/series; no duplicate ids.
 */
export async function searchLibrary(user: TwuanflixUser, rawTerm: string): Promise<LibraryHit[]> {
  const term = straightenQuotes(rawTerm).trim();
  const headers = { Authorization: `MediaBrowser Token="${user.token}"` };
  const get = async (path: string, params: Record<string, string>) => {
    const qs = new URLSearchParams({ userId: user.id, EnableTotalRecordCount: 'false', EnableUserData: 'false', ...params });
    const res = await requestJson<{ Items?: SearchItemDto[] }>('Jellyfin', `${config.jellyfinUrl}${path}?${qs}`, { headers });
    return res.Items ?? [];
  };
  const items = (types: string, limit: number, searchTerm = term) =>
    get('/Items', { searchTerm, IncludeItemTypes: types, Recursive: 'true', Limit: String(limit), Fields: 'PrimaryImageAspectRatio' });

  // One failing sub-query shouldn't empty the whole search, but if all fail, report it.
  const round1 = await Promise.allSettled([
    get('/Artists', { searchTerm: term, Limit: String(LIMITS.artists), Fields: 'PrimaryImageAspectRatio' }),
    items('MusicAlbum', LIMITS.albums),
    items('Audio', LIMITS.songs),
    items('Playlist', LIMITS.playlists),
    items('Movie,Series', LIMITS.video),
  ]);
  if (round1.every((r) => r.status === 'rejected')) throw (round1[0] as PromiseRejectedResult).reason;
  const [artists, albums, songs, playlists, video] = round1.map((r) => (r.status === 'fulfilled' ? r.value : []));

  let wordAlbums: SearchItemDto[] = [];
  let wordSongs: SearchItemDto[] = [];
  const words = requiredWords(term);
  if (words.length >= 2 && songs.length < 5) {
    const batches = await Promise.allSettled(wordSearchTerms(term).map((w) => items('Audio,MusicAlbum', LIMITS.wordPass, w)));
    const matched = batches.flatMap((b) => (b.status === 'fulfilled' ? b.value : [])).filter((i) => matchesAllWords(i, words));
    wordAlbums = matched.filter((i) => i.Type === 'MusicAlbum').slice(0, LIMITS.albums);
    wordSongs = matched.filter((i) => i.Type === 'Audio').slice(0, LIMITS.wordMatches);
  }

  const seen = new Set<string>();
  const hits: LibraryHit[] = [];
  for (const i of [...artists, ...albums, ...wordAlbums, ...songs, ...wordSongs, ...playlists, ...video]) {
    const key = normalizeId(i.Id);
    if (seen.has(key)) continue;
    seen.add(key);
    hits.push({
      id: i.Id,
      name: i.Name,
      type: i.Type,
      year: i.ProductionYear,
      artist: i.AlbumArtist ?? i.Artists?.[0],
      imageTag: i.ImageTags?.Primary,
    });
  }
  return hits;
}
