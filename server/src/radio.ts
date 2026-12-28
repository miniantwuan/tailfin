// Smarter radio: songs from the user's library that Last.fm says are similar to a seed song,
// album or artist. The app blends these with the seed artist's own songs; when this returns too
// little (no Last.fm key, unknown artist, nothing similar owned) the app falls back to its
// genre-based radio, so radio never gets worse than before.
//
// A seed with no genre tags (2026-12-25): the app's genre radio has nothing to go on there and used to
// fall through to Jellyfin's InstantMix, which then picks from the whole library (metal, country, pop
// and Christmas songs after one untagged metal song). For such a seed this fills the list up with songs
// from the seed's genre family, as genreBook.ts decides it (corrections, the artist's other albums,
// MusicBrainz), so the app gets enough from here and never asks InstantMix.
import { config } from './config.js';
import { requestJson } from './http.js';
import type { TwuanflixUser } from './jellyfin.js';
import { artistKey, similarTracks } from './lastfm.js';
import { similarArtists } from './similar.js';
import { albumCorrection } from './genreCorrections.js';
import { artistFamilyNow, isHolidayAlbum } from './genreBook.js';
import { genreFamiliesFor, type GenreFamilyResult } from './genreFamilies.js';
import { artistMbidOf, normId } from './tasteRules.js';
import { notForMixes, primaryArtist, type MixTrack } from './mixes.js';
import { isAliasName, knownArtists, makeArtistResolver, type ArtistRef, type ArtistResolver } from './names.js';
import { choiceRows, tasteFromRows } from './taste.js';

const MAX_SIMILAR_ARTISTS = 12;
/** Fewer owned similar artists than this, and we also look at artists similar to the similar ones. */
const DEEPEN_BELOW = 4;
/** How many of Last.fm's (unowned) similar artists to look through on that second step. */
const SECOND_STEP_ARTISTS = 6;
/** Second-step matches count for less than direct ones. */
const SECOND_STEP_WEIGHT = 0.5;
const RESULT_SIZE = 80;
// ProviderIds: Your music taste matches disliked songs by MusicBrainz recording id too.
const FIELDS = 'Genres,ProviderIds';
const SONGS_PER_ARTIST = 40;
/** Family top-up (a seed with no genre tags): this many of the family's artists, this many songs from each. */
const FAMILY_ARTISTS = 16;
const FAMILY_SONGS_PER_ARTIST = 5;

interface SeedItem extends MixTrack {
  Type: any;
  AlbumArtists?: { Name: string; Id: string }[];
}

type Get = <T>(path: string, params: Record<string, string>) => Promise<T>;
type ArtistIndex = { at: number; byKey: Map<string, { Id: string; Name: string; ids: string[] }>; resolver: ArtistResolver };

// Library artists (name → id) per user for an hour: radio is started often, the list rarely changes.
// `resolver`: the library's artists, so a combined credit ("2Pac / Above The Law") counts as its main artist.
const artistIndex = new Map<string, ArtistIndex>();
const INDEX_MS = 60 * 60 * 1000;

function shuffle<T>(list: T[]): T[] {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export interface RadioResponse {
  /** Similar songs by other artists, best first (seed artist excluded). */
  similar: MixTrack[];
  /** Whether Last.fm similarity was available for this seed. */
  similarity: boolean;
}

/** The seed's artist's MusicBrainz id (an artist's own, a song's first artist's, an album's album artist's), for ListenBrainz. */
function seedMbid(seed: SeedItem): string | undefined {
  const ids = seed.ProviderIds ?? {};
  const pick = (name: string) => Object.entries(ids).find(([k]) => k.toLowerCase() === name)?.[1];
  if (seed.Type === 'MusicAlbum') return pick('musicbrainzalbumartist')?.split(/[;/]/)[0]?.trim();
  return artistMbidOf(seed);
}

export async function similarForRadio(user: TwuanflixUser, seedId: string): Promise<RadioResponse> {
  const headers = { Authorization: `MediaBrowser Token="${user.token}"` };
  const get: Get = <T>(path: string, params: Record<string, string>) =>
    requestJson<T>('Jellyfin', `${config.jellyfinUrl}${path}?${new URLSearchParams({ userId: user.id, EnableTotalRecordCount: 'false', ...params })}`, { headers });

  const [seed] = (await get<{ Items?: SeedItem[] }>('/Items', { Ids: seedId, Fields: FIELDS })).Items ?? [];
  if (!seed) return { similar: [], similarity: false };

  let index = artistIndex.get(user.id);
  if (!index || Date.now() - index.at > INDEX_MS) {
    const [res, albumArtists] = await Promise.all([
      get<{ Items?: ArtistRef[] }>('/Artists', { EnableUserData: 'false', EnableImages: 'false' }),
      // Album artists only (Jellyfin's /Artists/AlbumArtists): the names a combined credit is split into.
      get<{ Items?: ArtistRef[] }>('/Artists/AlbumArtists', { EnableUserData: 'false', EnableImages: 'false' }).catch(() => ({ Items: [] as ArtistRef[] })),
    ]);
    // Known artists, as listeningProfile(): album artists except collaboration credits ("Willie Nelson &
    // Merle Haggard"), plus single-name track artists (guest spots, compilation tracks). names.ts knownArtists.
    const { known } = knownArtists(albumArtists.Items ?? [], res.Items ?? []);
    // By key; an alias's entry ("'N Sync") shares its canonical artist's key, whose own entry wins.
    const byKey = new Map<string, ArtistRef & { ids: string[] }>();
    for (const a of res.Items ?? []) {
      const key = artistKey(a.Name);
      const cur = byKey.get(key);
      if (!cur) byKey.set(key, { Id: a.Id, Name: a.Name, ids: [a.Id] });
      else {
        cur.ids.push(a.Id);
        if (isAliasName(cur.Name) && !isAliasName(a.Name)) Object.assign(cur, { Id: a.Id, Name: a.Name });
      }
    }
    index = { at: Date.now(), byKey, resolver: makeArtistResolver(known) };
    artistIndex.set(user.id, index);
  }
  const { resolver } = index;
  const seedArtist =
    seed.Type === 'MusicArtist'
      ? { Id: seed.Id, Name: seed.Name }
      : seed.Type === 'Audio'
        ? (primaryArtist(seed, resolver) ?? seed.AlbumArtists?.[0])
        : seed.AlbumArtists?.[0];
  // Christmas songs stay out of a radio that didn't start from one (genreBook.ts decides what counts).
  const holidaySeed = isHolidayAlbum({ name: seed.Type === 'MusicAlbum' ? seed.Name : seed.Album, tags: seed.Genres });
  const inSeason = (s: MixTrack) => holidaySeed || !isHolidayAlbum({ name: s.Album, tags: s.Genres });

  const found = await fromSimilarArtists(user, get, seed, seedArtist, index);
  const similar = found.similar.filter(inSeason);
  // The seed's own tags are enough for the app's genre radio: leave the rest to it, as before.
  if (similar.length >= RESULT_SIZE || seed.Genres?.length || !['Audio', 'MusicAlbum', 'MusicArtist'].includes(seed.Type)) return { ...found, similar };
  const more = await fromSeedFamily(user, get, seed, seedArtist, resolver, new Set(similar.map((s) => s.Id))).catch(() => [] as MixTrack[]);
  return { ...found, similar: [...similar, ...more.filter(inSeason)].slice(0, RESULT_SIZE) };
}

/**
 * Songs from the seed's genre family by other artists, for a seed with no genre tags of its own. The
 * family is the seed album's (a song or album) or the one most of the artist's albums are in, from
 * genreFamilies.ts; nothing when that is Other, which says nothing about the music.
 */
async function fromSeedFamily(user: TwuanflixUser, get: Get, seed: SeedItem, seedArtist: { Id: string; Name: string } | undefined, resolver: ArtistResolver, have: Set<string>): Promise<MixTrack[]> {
  const families = await genreFamiliesFor(user, 1);
  let family: GenreFamilyResult | undefined;
  if (seed.Type === 'MusicArtist') {
    const count = (f: GenreFamilyResult) => f.albums.filter((al) => al.AlbumArtists?.some((a) => normId(a.Id) === normId(seed.Id))).length;
    family = families.map((f) => ({ f, n: count(f) })).filter((x) => x.n > 0).sort((a, b) => b.n - a.n)[0]?.f;
  } else {
    const albumId = seed.Type === 'MusicAlbum' ? seed.Id : seed.AlbumId;
    family = albumId ? families.find((f) => f.albums.some((al) => normId(al.Id) === normId(albumId))) : undefined;
  }
  if (!family || family.key === 'other') return [];

  const seedKey = seedArtist?.Name ? artistKey(seedArtist.Name) : '';
  const albumIds = new Set(family.albums.map((al) => normId(al.Id)));
  const artists = shuffle(family.artists.filter((a) => artistKey(a.Name) !== seedKey)).slice(0, FAMILY_ARTISTS);
  const fetched = await Promise.all(
    artists.map((a) =>
      get<{ Items?: MixTrack[] }>('/Items', { IncludeItemTypes: 'Audio', Recursive: 'true', ArtistIds: a.Id, SortBy: 'Random', Fields: FIELDS, EnableUserData: 'true', Limit: String(SONGS_PER_ARTIST) })
        .then((r) => r.Items ?? [])
        .catch(() => [] as MixTrack[]),
    ),
  );
  // Your music taste, as for similar artists; every song here is in the one family.
  const taste = tasteFromRows(choiceRows(user.id), resolver);
  const seen = new Set(have);
  const perArtist = fetched.map((list, i) => {
    const wanted = artistKey(artists[i].Name);
    // ArtistIds also matches album artists: a guest's song on this artist's compilation stays out.
    const onTrack = (s: MixTrack) => s.ArtistItems?.some((a) => artistKey(a.Name) === wanted || resolver.keysOf(a.Name).includes(wanted));
    return shuffle(list)
      .filter((s) => {
        // Only the family's own albums: an artist's album in another family stays out.
        if (seen.has(s.Id) || !s.AlbumId || !albumIds.has(normId(s.AlbumId)) || notForMixes(s) || !onTrack(s)) return false;
        if (artistKey(primaryArtist(s, resolver)?.Name ?? '') === seedKey) return false;
        if (!taste.isEmpty && !taste.keepTrack(s, () => family!.key, Math.random)) return false;
        seen.add(s.Id);
        return true;
      })
      .slice(0, FAMILY_SONGS_PER_ARTIST);
  });
  // Round-robin, so the list doesn't come in clumps of one artist.
  const out: MixTrack[] = [];
  while (perArtist.some((l) => l.length)) for (const l of perArtist) if (l.length) out.push(l.shift()!);
  return out;
}

/** Songs by owned artists that Last.fm or ListenBrainz call similar to the seed's artist. */
async function fromSimilarArtists(user: TwuanflixUser, get: Get, seed: SeedItem, seedArtist: { Id: string; Name: string } | undefined, index: ArtistIndex): Promise<RadioResponse> {
  const { resolver } = index;

  // "Various Artists" compilations: Last.fm's similar artists for that name are noise; use genre radio.
  if (!seedArtist?.Name || artistKey(seedArtist.Name) === 'various artists') return { similar: [], similarity: false };

  // An alias ("George Strai") asks Last.fm by its canonical artist's name.
  const seedKey = artistKey(seedArtist.Name);
  const seedName = isAliasName(seedArtist.Name) ? (resolver.known.get(seedKey)?.Name ?? index.byKey.get(seedKey)?.Name ?? seedArtist.Name) : seedArtist.Name;
  const [artists, tracks] = await Promise.all([
    similarArtists(seedName, seedMbid(seed)),
    seed.Type === 'Audio' ? similarTracks(seedName, seed.Name) : Promise.resolve([]),
  ]);
  // Neither Last.fm nor ListenBrainz knows this artist: the app plays its genre radio instead.
  if (!artists.length && !tracks.length) return { similar: [], similarity: false };

  // Owned similar artists, by summed match (an artist also gets credit for its similar songs).
  const weight = new Map<string, { artist: { Id: string; Name: string }; match: number }>();
  const credit = (name: string, match: number) => {
    const owned = index.byKey.get(artistKey(name));
    if (!owned || artistKey(owned.Name) === artistKey(seedArtist.Name)) return;
    const cur = weight.get(owned.Id) ?? { artist: owned, match: 0 };
    cur.match += match;
    weight.set(owned.Id, cur);
  };
  artists.forEach((a) => credit(a.name, a.match));
  tracks.forEach((t) => credit(t.artist, t.match * 0.5));

  // Niche artists: Last.fm's similar artists are often ones the user doesn't own (BABYMETAL's 40
  // matched one owned artist). Look one step further: artists similar to the closest unowned ones.
  if (weight.size < DEEPEN_BELOW) {
    const unowned = artists.filter((a) => !index.byKey.has(artistKey(a.name))).slice(0, SECOND_STEP_ARTISTS);
    const second = await Promise.all(unowned.map((a) => similarArtists(a.name, a.mbid).then((list) => ({ via: a, list }))));
    for (const { via, list } of second) list.forEach((b) => credit(b.name, via.match * b.match * SECOND_STEP_WEIGHT));
  }

  const chosen = [...weight.values()].sort((a, b) => b.match - a.match).slice(0, MAX_SIMILAR_ARTISTS);
  if (!chosen.length) return { similar: [], similarity: true };

  // One request per artist (random songs each), so every chosen artist is represented; keep only
  // songs where that artist is on the track (ArtistIds also matches album artists).
  // By name: with duplicate artist entries, song ArtistItems ids can differ from /Artists ids.
  const chosenKeys = new Set(chosen.map((c) => artistKey(c.artist.Name)));
  const fetched = await Promise.all(
    chosen.map((c) =>
      get<{ Items?: MixTrack[] }>('/Items', {
        IncludeItemTypes: 'Audio',
        Recursive: 'true',
        ArtistIds: index.byKey.get(artistKey(c.artist.Name))?.ids.join(',') ?? c.artist.Id,
        SortBy: 'Random',
        Fields: FIELDS,
        EnableUserData: 'true',
        Limit: String(SONGS_PER_ARTIST),
      })
        .then((r) => r.Items ?? [])
        .catch(() => [] as MixTrack[]),
    ),
  );
  // Your music taste: disliked songs, and songs whose main artist is left out (the artist's own choice
  // first, then their family's), stay out; Less ones stay about half the time. A family here comes
  // from the artist's songs we fetched.
  const taste = tasteFromRows(choiceRows(user.id), resolver);
  // The owner's genre corrections (genreCorrections.ts) come first: the song's album, then its artist.
  const familyByArtist = new Map<string, string>();
  const nameOf = new Map<string, string>();
  if (!taste.isEmpty) {
    const lists = new Map<string, string[][]>();
    for (const s of fetched.flat()) {
      const name = primaryArtist(s, resolver)?.Name ?? '';
      const k = artistKey(name);
      nameOf.set(k, name);
      if (s.Genres?.length) lists.set(k, [...(lists.get(k) ?? []), s.Genres]);
      else if (!lists.has(k)) lists.set(k, []);
    }
    for (const [k, l] of lists) {
      const fam = artistFamilyNow({ name: nameOf.get(k) ?? k, tagLists: l }).key;
      if (l.length || fam !== 'other') familyByArtist.set(k, fam);
    }
  }
  const familyOf = (k: string, s?: { Album?: string }) => (s ? albumCorrection(nameOf.get(k) ?? k, s.Album)?.key : undefined) ?? familyByArtist.get(k);
  const allowed = (s: MixTrack) => taste.isEmpty || taste.keepTrack(s, familyOf, Math.random);
  const onTrack = (s: MixTrack) => s.ArtistItems?.some((a) => chosenKeys.has(artistKey(a.Name)) || resolver.keysOf(a.Name).some((k) => chosenKeys.has(k)));
  const seenSong = new Set<string>();
  const songs = fetched.flat().filter((s) => {
    if (seenSong.has(s.Id) || notForMixes(s) || !onTrack(s) || !allowed(s)) return false;
    seenSong.add(s.Id);
    return true;
  });

  // 1. Songs Last.fm named as similar to the seed song, in its order.
  const byTitle = new Map(songs.map((s) => [`${artistKey(primaryArtist(s, resolver)?.Name ?? '')}\u0000${artistKey(s.Name)}`, s]));
  const named: MixTrack[] = [];
  for (const t of tracks) {
    const hit = byTitle.get(`${artistKey(t.artist)}\u0000${artistKey(t.name)}`);
    if (hit && !named.includes(hit)) named.push(hit);
  }
  // 2. Then the similar artists' other songs: closer artists get more picks, round-robin so the
  //    list doesn't come in clumps of one artist.
  const namedIds = new Set(named.map((s) => s.Id));
  const perArtist = chosen.map((c, i) => ({
    left: shuffle(songs.filter((s) => artistKey(primaryArtist(s, resolver)?.Name ?? '') === artistKey(c.artist.Name) && !namedIds.has(s.Id))),
    // Closer artists get more picks. With only a few owned matches, take more from each.
    quota: chosen.length <= 3 ? 20 : Math.max(2, 8 - i),
  }));
  const rest: MixTrack[] = [];
  while (rest.length < RESULT_SIZE && perArtist.some((p) => p.left.length && p.quota > 0)) {
    for (const p of perArtist) {
      if (p.left.length && p.quota > 0) {
        rest.push(p.left.shift()!);
        p.quota--;
      }
    }
  }

  return { similar: [...named, ...rest].slice(0, RESULT_SIZE), similarity: true };
}
