// Name matching shared by mixes, the DJ, radio and Your music taste. No server imports, so the DJ's
// pure rules (djPlan.ts, tasteRules.ts) can be tested on their own.

/** Latin-only key: no accents, case, leading "The", "&" = "and", nothing but a-z and 0-9. */
export const asciiKey = (name: string) =>
  name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/^the\s+/, '')
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/**
 * Key for a name, with no aliases: asciiKey, or for names with no Latin letters or digits at all
 * (Japanese, Korean, Cyrillic…) the name's own letters and digits, lowercased. Without that fallback
 * every such name keys to "" and a Dislike on one of them would leave out all of them.
 */
export const nameKey = (name: string) =>
  asciiKey(name) ||
  name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

// ---- Artist aliases ----
// The owner's list of misspelt or variant artist names ("'N Sync" → "*NSYNC", "George Strai" → "George
// Strait"; genre-corrections.json "aliases", loaded by genreCorrections.ts). An alias keys as its
// canonical artist, so it is the same artist everywhere a name becomes a key (Your music taste, All
// artists, the DJ, mixes, radio, the filter and stored choices).
let aliasKeys = new Map<string, string>();

/** Sets the aliases (nameKey(alias) → nameKey(canonical)). genreCorrections.ts calls this. */
export function setArtistAliasKeys(map: Map<string, string>) {
  aliasKeys = map;
}

/**
 * Match key for an artist: nameKey, or the canonical artist's key when the name is one of the owner's
 * aliases. Every artist key (maps, stored choices, matching) goes through here.
 */
export const artistKey = (name: string) => {
  const k = nameKey(name);
  return aliasKeys.get(k) ?? k;
};

/** Whether a name is one of the owner's aliases (another name for an artist). */
export const isAliasName = (name: string) => aliasKeys.has(nameKey(name));

// ---- Combined artist names ----
// Some songs carry one artist tag that Jellyfin didn't split ("2Pac / Above The Law", "bbno$, Yung
// Gravy", "Avril Lavigne & Yellowcard Feat. Avril Lavigne"). Your music taste, the DJ and the mixes
// treat such a name as the known library artists inside it, and only those: a name is split only into
// parts that are themselves known artists, and a whole-name match always wins, so real band names with
// "&" or "," in them ("Earth, Wind & Fire", "Simon & Garfunkel") are never broken up. A joined album
// artist whose first part is itself an artist here ("Willie Nelson & Merle Haggard") is a collaboration
// credit, not a known artist (collabLeadOf), so it splits like any joined credit.

/** Separators between artists in one tag (case-insensitive). The capture group keeps them for rejoining. */
const ARTIST_SEPARATOR =
  /(\s*\/\s*|\s*;\s*|\s*,\s*|\s+&\s+|\s+and\s+|\s+feat\.?\s+|\s+ft\.?\s+|\s+featuring\s+|\s+x\s+|\s+with\s+)/i;

export interface ArtistRef {
  Id: string;
  Name: string;
}

/** Separators after which the rest of the name is a guest ("feat.", "ft.", "featuring", "with"). */
const GUEST_SEPARATOR = /^\s*(feat\.?|ft\.?|featuring|with)\s*$/i;

/** A name's parts and the separators between them (brackets are only decoration around a separator). */
function tokensOf(name: string): string[] {
  return name.replace(/[()[\]]/g, ' ').trim().split(ARTIST_SEPARATOR);
}

/**
 * Whether a name is one name, with no artist separator in it ("Radiohead", "Lil Nas X"; not
 * "Foo & Bar", "Foo feat. Bar"). Such a name in Jellyfin's artist list is a real artist even when it
 * has no album of its own (guest spots, compilations); a name with a separator might be two.
 */
export const isSingleName = (name: string) => !!artistKey(name) && tokensOf(name).length === 1;

export interface ArtistPart {
  key: string;
  /** After "feat." / "ft." / "featuring" / "with": a guest, never the main artist. */
  guest: boolean;
}

/** splitArtistName with each part marked as a guest or not. */
export function splitArtistParts(name: string, isKnown: (key: string) => boolean): ArtistPart[] {
  const whole = artistKey(name);
  if (!whole) return [];
  if (isKnown(whole)) return [{ key: whole, guest: false }];
  const tokens = tokensOf(name);
  const parts = tokens.filter((_, i) => i % 2 === 0);
  if (parts.length < 2) return [];
  const out: ArtistPart[] = [];
  for (let i = 0; i < parts.length; ) {
    let found = -1;
    for (let j = parts.length - 1; j >= i && found < 0; j--) {
      const key = artistKey(tokens.slice(i * 2, j * 2 + 1).join(''));
      if (key && isKnown(key)) {
        if (!out.some((p) => p.key === key)) {
          const guest = tokens.slice(1, i * 2).some((sep, k) => k % 2 === 0 && GUEST_SEPARATOR.test(sep));
          out.push({ key, guest });
        }
        found = j;
      }
    }
    i = found >= 0 ? found + 1 : i + 1;
  }
  return out;
}

/**
 * The known artists inside one artist name, in order, each once. `isKnown` takes an artistKey.
 * Left to right, the longest run of parts that is a known artist wins ("Earth, Wind & Fire feat. The
 * Emotions" → Earth, Wind & Fire + The Emotions); parts that match nothing are dropped. A name that
 * is itself known comes back whole. Returns artist keys; [] when nothing in it is known.
 */
export const splitArtistName = (name: string, isKnown: (key: string) => boolean): string[] =>
  splitArtistParts(name, isKnown).map((p) => p.key);

/**
 * A joined album-artist name that is a collaboration credit, not an artist of its own: its first part is
 * a known single-name artist ("Willie Nelson & Merle Haggard", "YUNGBLUD feat. Oliver Sykes" when
 * Willie Nelson and YUNGBLUD are artists here). Returns that first artist's key, else undefined. A name
 * whose first part isn't a known artist stays whole ("Prince Daddy & The Hyena", "Earth, Wind & Fire",
 * "Simon & Garfunkel"). `isSingleKnown` takes an artistKey: an artist with a one-name album credit or
 * a one-name entry in Jellyfin's artist list.
 */
export function collabLeadOf(name: string, isSingleKnown: (key: string) => boolean): string | undefined {
  if (isSingleName(name)) return undefined;
  const lead = artistKey(tokensOf(name)[0] ?? '');
  return lead && lead !== artistKey(name) && isSingleKnown(lead) ? lead : undefined;
}

/**
 * The library's known artists from Jellyfin's album artists and track artists (/Artists), by
 * artistKey: every album artist except collaboration credits (collabLeadOf), plus every single-name
 * track artist. `collabs`: each collaboration credit's key → its first artist's key. With no album
 * artists at all (the list couldn't be read), empty.
 */
export function knownArtists<A extends ArtistRef, B extends ArtistRef>(albumArtists: A[], trackArtists: B[]) {
  type T = A | B;
  const real = (a: T) => !!a?.Name && !!artistKey(a.Name) && !/^various artists$/i.test(a.Name);
  const singles = new Set([...albumArtists, ...trackArtists].filter((a) => real(a) && isSingleName(a.Name)).map((a) => artistKey(a.Name)));
  const known = new Map<string, T>();
  const collabs = new Map<string, string>();
  if (!albumArtists.some(real)) return { known, collabs };
  for (const a of albumArtists.filter(real)) {
    const key = artistKey(a.Name);
    const lead = collabLeadOf(a.Name, (k) => singles.has(k));
    if (lead) collabs.set(key, lead);
    else if (!known.has(key) || (isAliasName(known.get(key)!.Name) && !isAliasName(a.Name))) known.set(key, a);
  }
  for (const a of trackArtists.filter(real)) {
    const key = artistKey(a.Name);
    if (!isSingleName(a.Name)) continue;
    // A canonical name wins over an alias's entry ("*NSYNC" over "'N Sync").
    if (!known.has(key) || (isAliasName(known.get(key)!.Name) && !isAliasName(a.Name))) known.set(key, a);
  }
  return { known, collabs };
}

export type ArtistResolver = ReturnType<typeof makeArtistResolver>;

/**
 * Name resolution against the library's known artists (album artists Jellyfin knows, by artistKey).
 * Shared by Your music taste's artist list, the song's main artist (Dislike / Less / More), the DJ and
 * the mixes, so they all agree. With no known artists at all (the album list couldn't be read), every
 * name counts as itself, as before.
 */
export function makeArtistResolver<T extends ArtistRef>(known: Map<string, T>) {
  const cache = new Map<string, ArtistPart[]>();
  function partsOf(name: string): ArtistPart[] {
    let hit = cache.get(name);
    if (!hit) {
      const whole = artistKey(name);
      hit = known.size ? splitArtistParts(name, (k) => known.has(k)) : whole ? [{ key: whole, guest: false }] : [];
      cache.set(name, hit);
    }
    return hit;
  }
  /** The known artists (keys) a name stands for: itself, the known parts of a combined name, or none. Guests included. */
  const keysOf = (name: string): string[] => partsOf(name).map((p) => p.key);
  /**
   * The main known artist (key) of a name: its first known part that isn't a guest ("Foo feat. 2Pac"
   * has none: 2Pac is only a guest there). Undefined when there is none.
   */
  const mainKeyOf = (name: string): string | undefined => partsOf(name).find((p) => !p.guest)?.key;
  /**
   * A song's main artist: the first known, non-guest artist in its first (tag order) artist credit, as the song's
   * own ArtistItems entry when it has one (else the library's). Jellyfin 10.11 builds ArtistItems in
   * database order, so the first name in Artists decides. When that credit holds no known artist, the
   * credit itself (as before), so guest spots never become the main artist.
   */
  function mainOf(t: { Artists?: string[]; ArtistItems?: ArtistRef[] }): ArtistRef | undefined {
    const first = t.Artists?.[0] ?? t.ArtistItems?.[0]?.Name;
    const key = first ? mainKeyOf(first) : undefined;
    if (key) {
      // The song's own entry, unless it's an alias ("'N Sync"): then the canonical artist's.
      const own = t.ArtistItems?.find((a) => artistKey(a.Name) === key);
      if (own && !(isAliasName(own.Name) && known.has(key))) return { Id: own.Id, Name: own.Name };
      const lib = known.get(key);
      if (lib) return { Id: lib.Id, Name: lib.Name };
    }
    return t.ArtistItems?.find((a) => artistKey(a.Name) === artistKey(t.Artists?.[0] ?? '')) ?? t.ArtistItems?.[0];
  }
  return { keysOf, mainKeyOf, mainOf, known };
}

/** Resolution with no library known: every name is itself (the main artist is the first in Artists). */
export const plainResolver = makeArtistResolver(new Map<string, ArtistRef>());
