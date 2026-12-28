// Genre corrections: an owner-kept list (server/genre-corrections.json) for artists and albums whose
// Last.fm / beets tags put them in the wrong family (Turnstile tagged "Electronic"). An album entry
// beats an artist entry, and an artist entry beats the tags. Names match with artistKey (case, accents,
// punctuation and a leading "The" don't matter). Read once when the server starts; a restart picks up
// edits. A bad entry is logged and skipped, and a missing or broken file means no corrections: the
// server never fails to start over it.
//
// Every place that works out a family from tags goes through here (Library › Genres, Your music taste,
// All artists, the DJ, mixes, Discover and radio), so they all agree.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { artistFamily, familyByKey, mainFamily, type GenreFamily } from './genres.js';
import { artistKey, nameKey, setArtistAliasKeys } from './names.js';

export interface GenreCorrections {
  /** artistKey(artist) → family. */
  artists: Map<string, GenreFamily>;
  /** `${artistKey(artist)}\u0000${nameKey(album)}` → family. */
  albums: Map<string, GenreFamily>;
  /** The owner's artist aliases: nameKey(alias) → nameKey(canonical) ("'N Sync" → "*NSYNC"). */
  aliases: Map<string, string>;
}

/** server/genre-corrections.json (from src/ under tsx, or dist/ once built); GENRE_CORRECTIONS_FILE overrides. */
export const DEFAULT_CORRECTIONS_FILE = fileURLToPath(new URL('../genre-corrections.json', import.meta.url));

const albumId = (artist: string, album: string) => `${artistKey(artist)}\u0000${nameKey(album)}`;
const empty = (): GenreCorrections => ({ artists: new Map(), albums: new Map(), aliases: new Map() });
type Log = (msg: string) => void;
const warn: Log = (msg) => console.warn(`genre-corrections: ${msg}`);

/** Checks a parsed file. Bad entries are logged and skipped; never throws. */
export function parseGenreCorrections(raw: unknown, log: Log = warn): GenreCorrections {
  const out = empty();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    log('the file must be a JSON object with "artists" and "albums"; no corrections used');
    return out;
  }
  const { artists = {}, albums = [], aliases = {} } = raw as { artists?: unknown; albums?: unknown; aliases?: unknown };

  // Aliases first: artist and album entries under an alias count for the canonical artist.
  if (aliases && typeof aliases === 'object' && !Array.isArray(aliases)) {
    const pairs = Object.entries(aliases as Record<string, unknown>).filter(([name]) => !name.startsWith('_'));
    const aliasNames = new Set(pairs.map(([name]) => nameKey(name)));
    for (const [name, to] of pairs) {
      const where = `alias ${JSON.stringify(name)}`;
      if (!nameKey(name)) log(`${where}: empty name, skipped`);
      else if (typeof to !== 'string' || !nameKey(to)) log(`${where}: needs the artist's real name, skipped`);
      else if (nameKey(to) === nameKey(name)) log(`${where}: already matches ${JSON.stringify(to)} (case and punctuation don't matter), skipped`);
      else if (aliasNames.has(nameKey(to))) log(`${where}: ${JSON.stringify(to)} is itself an alias; point it at the real name, skipped`);
      else out.aliases.set(nameKey(name), nameKey(to));
    }
  } else log('"aliases" must be an object of alias → artist name; skipped');
  /** An artist name's key under these aliases (artistKey uses the ones in force, not these yet). */
  const keyOf = (name: string) => out.aliases.get(nameKey(name)) ?? nameKey(name);
  const family = (key: unknown, where: string): GenreFamily | undefined => {
    const fam = typeof key === 'string' ? familyByKey(key.trim()) : undefined;
    if (!fam) log(`${where}: unknown family ${JSON.stringify(key)}, skipped`);
    return fam;
  };

  if (artists && typeof artists === 'object' && !Array.isArray(artists)) {
    for (const [name, key] of Object.entries(artists as Record<string, unknown>)) {
      if (name.startsWith('_')) continue; // notes
      if (!artistKey(name)) {
        log(`artist ${JSON.stringify(name)}: empty name, skipped`);
        continue;
      }
      const fam = family(key, `artist "${name}"`);
      if (fam) out.artists.set(keyOf(name), fam);
    }
  } else log('"artists" must be an object of artist name → family; skipped');

  if (Array.isArray(albums)) {
    albums.forEach((e: unknown, i) => {
      const { artist, album, family: key } = (e && typeof e === 'object' ? e : {}) as Record<string, unknown>;
      const where = `album entry ${i + 1}`;
      if (typeof artist !== 'string' || !artistKey(artist)) return log(`${where}: needs "artist", skipped`);
      if (typeof album !== 'string' || !artistKey(album)) return log(`${where} (${artist}): needs "album" (the album's name as Jellyfin shows it), skipped`);
      const fam = family(key, `${where} (${artist} – ${album})`);
      if (fam) out.albums.set(`${keyOf(artist)}\u0000${nameKey(album)}`, fam);
    });
  } else log('"albums" must be a list of { artist, album, family }; skipped');
  return out;
}

/** Reads and checks the file. A missing or unreadable file means no corrections (logged). */
export function loadGenreCorrections(file = process.env.GENRE_CORRECTIONS_FILE || DEFAULT_CORRECTIONS_FILE, log: Log = warn): GenreCorrections {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    log(`${file} not found; no corrections used`);
    return empty();
  }
  try {
    return parseGenreCorrections(JSON.parse(text), log);
  } catch (e) {
    log(`${file} is not valid JSON (${(e as Error).message}); no corrections used`);
    return empty();
  }
}

let current: GenreCorrections | undefined;
/** Puts a set in force, aliases included (names.ts artistKey). */
function use(c: GenreCorrections) {
  current = c;
  setArtistAliasKeys(c.aliases);
  return c;
}
const corrections = () => current ?? use(loadGenreCorrections());
/** The set in force (the admin page shows how many there are). */
export const genreCorrections = () => corrections();

/** Loads the file now (at server start, so bad entries show in the log right away). */
export function initGenreCorrections(log: Log = warn) {
  return use(loadGenreCorrections(undefined, (msg) => log(`genre-corrections: ${msg}`)));
}

/** Tests: use these corrections instead of the file. */
export function setGenreCorrections(c: GenreCorrections) {
  use(c);
}

/** The owner's family for an artist, if they set one. */
export const artistCorrection = (artist: string | undefined): GenreFamily | undefined =>
  artist ? corrections().artists.get(artistKey(artist)) : undefined;

/** The owner's family for one album by an artist, if they set one. */
export const albumCorrection = (artist: string | undefined, album: string | undefined): GenreFamily | undefined =>
  artist && album ? corrections().albums.get(albumId(artist, album)) : undefined;

/** An artist's one family: the owner's correction, else from all their albums' tags (genres.ts artistFamily). */
export const correctedArtistFamily = (artist: string | undefined, albumTags: string[][]): GenreFamily =>
  artistCorrection(artist) ?? artistFamily(albumTags);

/**
 * One album's family: its own correction; else its artist's (corrected) family when that says
 * anything (albums follow their artist); else from its own tags.
 */
export function correctedAlbumFamily(artist: string | undefined, album: string | undefined, tags: string[], artistFam?: GenreFamily): GenreFamily {
  const own = albumCorrection(artist, album);
  if (own) return own;
  const fromArtist = artistCorrection(artist) ?? artistFam;
  return fromArtist && fromArtist.key !== 'other' ? fromArtist : mainFamily(tags);
}
