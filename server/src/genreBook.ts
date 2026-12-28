// The one place that decides genre families (owner, 2026-12-18: "keep the genre designation to one part
// of the server ... a complete package once it is public"). Every artist gets one main family, and every
// album its own family; Library › Genres, Your music taste, the DJ, mixes and radio all ask here.
//
// An artist's family: the owner's correction (genreCorrections.ts); else from all their albums' tags
// together (genres.ts artistFamily); else, when none of their albums carries a usable tag, their online
// genres (genreLookup.ts: MusicBrainz, then Last.fm while its key can read).
//
// An album's family: the owner's correction for that album; else its artist's family, unless its own
// tags say another family AND MusicBrainz's genres for the album (its release group) agree. So blackbear's
// pop-punk album can count as Punk, while one album wrongly tagged Death Metal stays with its artist
// (2026-12-18 tag scan: Kid Rock's "Bad Reputation" tagged Brutal Death Metal). An album with no usable
// tags, or none on MusicBrainz, follows its artist.
//
// Online answers are cached for 30 days. A caller waits for new lookups up to `waitMs` (4 s); slower
// ones carry on in the background and count from the next time (`onLate` lets a cache be dropped).
import { albumCorrection, artistCorrection, correctedArtistFamily } from './genreCorrections.js';
import { cachedOnlineGenres, cachedReleaseGroupGenres, onlineGenres, releaseGroupGenres } from './genreLookup.js';
import { familyOf, mainFamily, OTHER, type GenreFamily } from './genres.js';

export const GENRE_WAIT_MS = 4000;

export interface BookArtist {
  name: string;
  /** MusicBrainz artist id, when known. */
  mbid?: string;
  /** The genre tags of each of their albums. */
  tagLists: string[][];
}

export interface BookAlbum {
  /** Album artist's name (undefined for Various Artists). */
  artist?: string;
  name: string;
  tags: string[];
  /** MusicBrainz release group id (Jellyfin ProviderIds.MusicBrainzReleaseGroup), when tagged. */
  releaseGroup?: string;
}

/** An album's MusicBrainz release group id from Jellyfin's provider ids. */
export const releaseGroupOf = (ids?: Record<string, string>): string | undefined => {
  const v = ids && Object.entries(ids).find(([k]) => k.toLowerCase() === 'musicbrainzreleasegroup')?.[1];
  return v && /^[0-9a-f-]{36}$/i.test(v) ? v : undefined;
};

/**
 * Whether an album is Christmas / holiday music, whatever family it files under: its tags say so, or
 * its name does ("A Classic Christmas" by a country singer follows its artist into Country, but nobody
 * wants it in a country radio in July). Radio leaves such albums out unless it started from one.
 */
export const isHolidayAlbum = (al: { name?: string; tags?: string[] }): boolean =>
  [al.name ?? '', ...(al.tags ?? [])].some((t) => familyOf(t).key === 'holiday');

/** An artist's family from their own albums' tags and the owner's correction alone; 'other' when those say nothing. */
const fromTags = (a: BookArtist) => correctedArtistFamily(a.name, a.tagLists);

/** An artist's one family, from what is known now (corrections, tags, cached online genres). */
export function artistFamilyNow(a: BookArtist): GenreFamily {
  const fam = fromTags(a);
  if (fam.key !== 'other') return fam;
  const online = cachedOnlineGenres({ Name: a.name, mbid: a.mbid });
  return online?.length ? mainFamily(online) : OTHER;
}

/** Whether an album's own tags point away from its artist's family (then MusicBrainz is asked about it). */
function disagrees(al: BookAlbum, artistFam?: GenreFamily): GenreFamily | undefined {
  if (albumCorrection(al.artist, al.name)) return undefined;
  const follow = artistCorrection(al.artist) ?? artistFam;
  const own = mainFamily(al.tags);
  if (!follow || follow.key === 'other' || own.key === 'other' || own.key === follow.key) return undefined;
  return own;
}

/** An album's family, from what is known now. `artistFam` is its artist's (artistFamilyNow). */
export function albumFamilyNow(al: BookAlbum, artistFam?: GenreFamily): GenreFamily {
  const fixed = albumCorrection(al.artist, al.name);
  if (fixed) return fixed;
  const follow = artistCorrection(al.artist) ?? artistFam;
  const own = disagrees(al, artistFam);
  if (!own) return follow && follow.key !== 'other' ? follow : mainFamily(al.tags);
  const mb = al.releaseGroup ? cachedReleaseGroupGenres(al.releaseGroup) : undefined;
  return mb?.length && mainFamily(mb).key === own.key ? own : follow!;
}

/**
 * Looks up what these artists and albums need online and isn't cached yet: online genres for artists
 * whose albums say nothing, MusicBrainz genres for albums whose tags disagree with their artist.
 * Waits up to `waitMs`; `onLate` runs once if lookups were still going then and have finished since.
 */
export async function lookUpGenres(
  input: { artists?: BookArtist[]; albums?: { album: BookAlbum; artistFam?: GenreFamily }[] },
  opts: { waitMs?: number; onLate?: () => void } = {},
): Promise<void> {
  const jobs: Promise<unknown>[] = [];
  for (const a of input.artists ?? []) {
    if (fromTags(a).key !== 'other' || cachedOnlineGenres({ Name: a.name, mbid: a.mbid })) continue;
    jobs.push(onlineGenres({ Name: a.name, mbid: a.mbid }));
  }
  for (const { album, artistFam } of input.albums ?? []) {
    if (!album.releaseGroup || !disagrees(album, artistFam) || cachedReleaseGroupGenres(album.releaseGroup)) continue;
    jobs.push(releaseGroupGenres(album.releaseGroup));
  }
  if (!jobs.length) return;
  const all = Promise.all(jobs);
  let timer: NodeJS.Timeout | undefined;
  const timedOut = await Promise.race([all.then(() => false), new Promise<boolean>((r) => (timer = setTimeout(() => r(true), opts.waitMs ?? GENRE_WAIT_MS)))]);
  clearTimeout(timer);
  if (timedOut && opts.onLate) void all.then(() => opts.onLate!());
}
