// Your music taste: how a person's More / Dislike choices apply to a song or an artist. Pure (no
// database or Jellyfin), so the rules can be tested on their own; taste.ts stores the choices.
//
// The rules (owner's spec, docs/cards/music-taste-dj.md):
// - Dislike leaves a family, artist or song out of the DJ, daily mixes, Discover, radio and Shuffle all.
// - An artist's own More or Dislike beats their family's choice (Metal disliked + Sleep Token on More still plays
//   Sleep Token); an artist on Less in a disliked family stays out (owner, Dec 18).
// - A song counts as its main artist: a song where a disliked artist only features still plays.
// - More (artist, or the artist's family when the artist has no choice) weighs about 2x.
// - Less (family, artist or song) comes up about half as often (DJ.lessWeight) in the DJ, daily mixes,
//   Discover, radio and Shuffle all; mixes and Discover never start (seed) from a Less family or artist.
// - The "Other" family (songs whose genres fit no family) isn't choosable: it always behaves as Normal.
// - Favorites never override a Dislike: a disliked song is disliked whatever its favorite state.
import { DJ } from './djPlan.js';
import { artistKey, plainResolver, type ArtistResolver } from './names.js';

export type ChoiceKind = 'family' | 'artist' | 'song';
/** A stored choice. Normal is no row. */
export type ChoiceValue = 'more' | 'less' | 'dislike';
export const CHOICE_VALUES = ['more', 'normal', 'less', 'dislike'] as const;
/** The family key that is never choosable (genres.ts OTHER). */
export const OTHER_FAMILY = 'other';

export interface ChoiceRow {
  id: number;
  user_id: string;
  kind: ChoiceKind;
  key: string;
  value: ChoiceValue;
  name: string;
  artist_name: string | null;
  mbid: string | null;
  jellyfin_id: string | null;
  mb_recording: string | null;
  tag_key: string | null;
  changed_at: string;
}

/** The song fields the rules read (Jellyfin BaseItemDto; ProviderIds needs Fields=ProviderIds). */
export interface TasteTrack {
  Id: string;
  Name: string;
  Album?: string;
  AlbumId?: string;
  AlbumArtist?: string;
  IndexNumber?: number;
  ParentIndexNumber?: number;
  ProviderIds?: Record<string, string>;
  Artists?: string[];
  ArtistItems?: { Name: string; Id: string }[];
  Genres?: string[];
}

export const normId = (id: string) => id.replace(/-/g, '').toLowerCase();

/** MusicBrainz recording id: Jellyfin reads MUSICBRAINZ_TRACKID into ProviderIds.MusicBrainzRecording (10.9+). */
export function recordingOf(t: Pick<TasteTrack, 'ProviderIds'>): string | undefined {
  const ids = t.ProviderIds ?? {};
  const k = Object.keys(ids).find((x) => x.toLowerCase() === 'musicbrainzrecording');
  return k && ids[k] ? ids[k].toLowerCase() : undefined;
}

/** MusicBrainz artist id (ProviderIds.MusicBrainzArtist), when tagged. */
export function artistMbidOf(x: Pick<TasteTrack, 'ProviderIds'>): string | undefined {
  const ids = x.ProviderIds ?? {};
  const k = Object.keys(ids).find((y) => y.toLowerCase() === 'musicbrainzartist');
  return k && ids[k] ? ids[k].toLowerCase() : undefined;
}

/**
 * A song's tag key: album artist | album | disc | track | title, normalised. Mirrors Jellyfin's own
 * user-data key for songs (Audio.GetUserDataKeys), so it survives a rescan that changes the item id.
 */
export const tagKeyOf = (t: Pick<TasteTrack, 'AlbumArtist' | 'Album' | 'ParentIndexNumber' | 'IndexNumber' | 'Name'>) =>
  [artistKey(t.AlbumArtist ?? ''), artistKey(t.Album ?? ''), t.ParentIndexNumber ?? '', t.IndexNumber ?? '', artistKey(t.Name ?? '')].join('|');

/**
 * The song's main artist: the first known artist in its first (tag order) artist credit, so a combined
 * credit ("2Pac / Above The Law") counts as 2Pac. See names.ts makeArtistResolver; same as mixes.ts primaryArtist().
 */
export const mainArtistOf = (t: Pick<TasteTrack, 'Artists' | 'ArtistItems'>, resolver: ArtistResolver = plainResolver) => resolver.mainOf(t);

export type Taste = ReturnType<typeof makeTaste>;

/**
 * The rules for one person's choices. `onSongResolved` is called when a disliked song was found again
 * under a new Jellyfin id (by recording id or tag key), so the caller can save the new id.
 */
export function makeTaste(rows: ChoiceRow[], onSongResolved?: (row: ChoiceRow, newId: string) => void, resolver: ArtistResolver = plainResolver) {
  // "Other" isn't choosable: a stored choice for it (from before it was hidden) is ignored.
  rows = rows.filter((r) => !(r.kind === 'family' && r.key === OTHER_FAMILY));
  const families = new Map<string, ChoiceValue>();
  const artists = new Map<string, ChoiceRow>();
  const songById = new Map<string, ChoiceRow>();
  const songByRecording = new Map<string, ChoiceRow>();
  const songByTag = new Map<string, ChoiceRow>();
  for (const r of rows) {
    if (r.kind === 'family') families.set(r.key, r.value);
    else if (r.kind === 'artist') artists.set(r.key, r);
    else {
      songById.set(r.key, r);
      if (r.mb_recording) songByRecording.set(r.mb_recording, r);
      if (r.tag_key) songByTag.set(r.tag_key, r);
    }
  }

  const artistChoice = (key: string) => artists.get(key)?.value;
  const familyChoice = (family?: string) => (family && family !== OTHER_FAMILY ? families.get(family) : undefined);

  /**
   * Whether an artist may play in the DJ, mixes, Discover and radio. Their own Dislike or More decides;
   * otherwise a disliked family leaves them out, Less included (owner, Dec 18: with Hip-Hop disliked,
   * Drake on Less stays out, Post Malone on More still plays).
   */
  function allowsArtist(key: string, family?: string): boolean {
    const own = artistChoice(key);
    if (own === 'dislike') return false;
    if (own === 'more') return true;
    return familyChoice(family) !== 'dislike';
  }

  /**
   * How often this artist comes up: 0 when left out (allowsArtist), about 2 for More, about 0.5 for Less,
   * else 1. Their own choice wins; with none, their family's.
   */
  function weightOf(key: string, family?: string): number {
    if (!allowsArtist(key, family)) return 0;
    const choice = artistChoice(key) ?? familyChoice(family);
    if (choice === 'dislike') return 0;
    if (choice === 'more') return DJ.moreWeight;
    if (choice === 'less') return DJ.lessWeight;
    return 1;
  }

  /** Whether mixes and Discover may start (seed) from this artist: not Less or Dislike (theirs, or their family's). */
  const seedsMixes = (key: string, family?: string) => weightOf(key, family) >= 1;

  /** "artist" when the artist is on More, "family" when their family is (and the artist has no choice). */
  function moreSource(key: string, family?: string): 'artist' | 'family' | undefined {
    const own = artistChoice(key);
    if (own === 'more') return 'artist';
    if (!own && familyChoice(family) === 'more') return 'family';
    return undefined;
  }

  /**
   * The Dislike row for this song (by id, then recording id, then tag key), if any. `rekey`: the row's
   * own id is known to be gone (routes/taste.ts checked), so save this song's id as the row's new id.
   * Not done otherwise: a second copy of the same recording (album and compilation) would make the row's
   * id flip back and forth.
   */
  function songRow(t: TasteTrack, rekey = false): ChoiceRow | undefined {
    if (!songById.size) return undefined;
    const id = normId(t.Id);
    const direct = songById.get(id);
    if (direct) return direct;
    const rec = recordingOf(t);
    const row = (rec && songByRecording.get(rec)) || songByTag.get(tagKeyOf(t));
    if (rekey && row && row.key !== id) {
      // Found again under a new id (library rescan): remember the new id.
      songById.delete(row.key);
      onSongResolved?.(row, id);
      row.key = id;
      row.jellyfin_id = id;
      songById.set(id, row);
    }
    return row;
  }

  /** The Dislike row for this song, if any (see songRow). */
  function dislikedSong(t: TasteTrack, rekey = false): ChoiceRow | undefined {
    const row = songRow(t, rekey);
    return row?.value === 'dislike' ? row : undefined;
  }

  /** The song's own choice: more, less, dislike, or undefined for Normal. */
  const songChoice = (t: TasteTrack) => songRow(t)?.value;

  /** The song's main artist's key (combined credits resolved to the first known artist). */
  const mainKeyOf = (t: TasteTrack): string | undefined => {
    const main = mainArtistOf(t, resolver)?.Name ?? t.Artists?.[0];
    return main ? artistKey(main) : undefined;
  };

  /**
   * Whether a song may play in the DJ, mixes, Discover, radio and Shuffle all. It counts as its main
   * artist (guest spots don't matter); `familyOfArtist` gives that artist's family, and with the song the
   * family its album counts in (genreBook.ts). A disliked family leaves the song out either way: Punk
   * disliked leaves out blackbear's punk album, Hip-Hop disliked all of blackbear.
   */
  function allowsTrack(t: TasteTrack, familyOfArtist: (key: string, t?: TasteTrack) => string | undefined): boolean {
    if (dislikedSong(t)) return false;
    const key = mainKeyOf(t);
    if (!key) return true;
    const songFam = familyOfArtist(key, t);
    const artistFam = familyOfArtist(key);
    return allowsArtist(key, songFam) && (artistFam === songFam || allowsArtist(key, artistFam));
  }

  /**
   * How often a song comes up where it is picked from a pool (mixes, Discover, radio): 0 left out, about
   * 0.5 when the song, its main artist or (with no artist choice) its family is on Less, 0.25 for both a
   * Less song and a Less artist; else 1. More doesn't raise it above 1 (More works by seeding and
   * weighting artists). `artistLevel: false` leaves out the artist and family part, for the DJ, which
   * already weighs artists by weightOf.
   */
  function trackWeight(t: TasteTrack, familyOfArtist: (key: string, t?: TasteTrack) => string | undefined, artistLevel = true): number {
    if (!allowsTrack(t, familyOfArtist)) return 0;
    let w = songChoice(t) === 'less' ? DJ.lessWeight : 1;
    if (artistLevel) {
      const key = mainKeyOf(t);
      if (key) w *= Math.min(1, weightOf(key, familyOfArtist(key, t)));
    }
    return w;
  }

  /** Keeps a song with its trackWeight as the chance (no random draw when the weight is 0 or 1). */
  function keepTrack(t: TasteTrack, familyOfArtist: (key: string, t?: TasteTrack) => string | undefined, rng: () => number, artistLevel = true): boolean {
    const w = trackWeight(t, familyOfArtist, artistLevel);
    return w >= 1 || (w > 0 && rng() < w);
  }

  return {
    rows,
    isEmpty: rows.length === 0,
    hasDislikes: rows.some((r) => r.value === 'dislike'),
    hasLess: rows.some((r) => r.value === 'less'),
    families,
    artists,
    artistChoice,
    familyChoice,
    allowsArtist,
    weightOf,
    moreSource,
    seedsMixes,
    dislikedSong,
    songChoice,
    mainKeyOf,
    allowsTrack,
    trackWeight,
    keepTrack,
  };
}
