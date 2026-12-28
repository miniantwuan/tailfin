// Starting "radio" in one place, so every entry point behaves the same: the seed
// song plays first, the queue is labeled, and the Now Playing screen opens so
// people can see what's happening.
//
// Why not just Jellyfin's InstantMix: in 10.9–10.11 it is "200 random songs that
// share ANY one genre with the seed" (MusicManager.GetInstantMixFromGenreIds), and
// when the seed has no genres the filter is dropped and it returns random songs
// from the whole library. One broad tag ("Rock", "Pop") or a missing tag is enough
// to go from Babymetal to Willie Nelson. So we build the mix ourselves:
//   1. the seed song (if any), then songs by the seed's own artist(s), mixed in at
//      about one in three;
//   2. songs by other artists in the seed's core genres (at most 3; for an artist,
//      only genres on at least a quarter of their songs), most shared genres first;
//   3. only when no genres are known at all: InstantMix, as before.
// At most 4 requests, all against endpoints Jellyfin 10.9+ has.
//
// Smarter radio: when a Twuanflix server with Last.fm is set up, step 2 uses its "similar songs"
// (songs and artists Last.fm calls similar, that you own) instead of genres. If it returns too
// few, or isn't set up, the genre radio above runs as before.
import { notForMixes } from './shuffle';
import { router } from 'expo-router';
import { music, type Item } from './jellyfin';
import { DJ_SOURCE } from './dj';
import { player, toTrack, usePlayer, type Track } from './player';
import { useSettings } from './settings';
import { continueFrom, endedAtLast, radioStart, type QueueView } from './radioRules';
import { twuanflix, twuanflixConfigured } from './twuanflix';
import { withoutDisliked } from './taste';

export class EmptyMixError extends Error {}

const RADIO_SIZE = 60;
const MAX_GENRES = 3;
const ARTIST_SAMPLE = 30;
const GENRE_SAMPLE = 150;
/** This many similar songs from the server, and no genre top-up is needed. */
const MIN_SERVER_SIMILAR = 10;

/**
 * Tags too broad to say two artists sound alike ("Rock" covers BABYMETAL and Kid Rock). When the
 * seed has any more specific genre, genre top-ups must share one of those.
 */
const BROAD_GENRES = new Set(['rock', 'pop', 'alternative', 'indie', 'electronic', 'dance', 'hip hop', 'hip-hop', 'rap', 'r&b', 'country', 'folk', 'jazz', 'soul', 'blues', 'world', 'soundtrack', 'other', 'unknown']);

/** Keep only songs sharing one of the seed's specific genres (or all, if the seed has none). */
export function shareSpecificGenre(songs: Item[], genres: GenreRef[]): Item[] {
  const specific = new Set(genres.map((g) => genreKey(g.name)).filter((g) => !BROAD_GENRES.has(g)));
  if (!specific.size) return songs;
  return songs.filter((s) => (s.Genres ?? []).some((g) => specific.has(genreKey(g))));
}

const idKey = (id: string) => id.replace(/-/g, '').toLowerCase();
const genreKey = (g: string) => g.trim().toLowerCase();

interface GenreRef {
  id?: string;
  name: string;
}

function itemGenres(item: Item): GenreRef[] {
  const byName = new Map((item.GenreItems ?? []).map((g) => [genreKey(g.Name), g.Id]));
  const seen = new Set<string>();
  const out: GenreRef[] = [];
  for (const name of item.Genres ?? []) {
    const k = genreKey(name);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push({ id: byName.get(k), name });
  }
  return out;
}

function seedArtistIds(item: Item): string[] {
  if (item.Type === 'MusicArtist') return [item.Id];
  const list = item.Type === 'Audio' ? (item.ArtistItems?.length ? item.ArtistItems : item.AlbumArtists) : item.AlbumArtists;
  return [...new Set((list ?? []).map((a) => a.Id))];
}

/** How many of these songs carry each genre, most common first (ties keep first-seen order). */
function genreCounts(songs: Item[]) {
  const counts = new Map<string, { ref: GenreRef; n: number; first: number }>();
  let order = 0;
  for (const s of songs) {
    for (const g of itemGenres(s)) {
      const k = genreKey(g.name);
      const cur = counts.get(k);
      if (cur) cur.n++;
      else counts.set(k, { ref: g, n: 1, first: order++ });
    }
  }
  return [...counts.values()].sort((a, b) => b.n - a.n || a.first - b.first);
}

/** Genres on at least a quarter of the artist's tagged songs, so one odd tag doesn't steer the radio. */
function typicalGenres(songs: Item[]): GenreRef[] {
  const tagged = songs.filter((s) => s.Genres?.length).length;
  const min = Math.max(1, Math.ceil(tagged / 4));
  return genreCounts(songs).filter((c) => c.n >= min).map((c) => c.ref);
}

/** Share of the artist's tagged songs carrying each genre (0–1). */
export function genreShares(songs: Item[]): Map<string, number> {
  const tagged = songs.filter((s) => s.Genres?.length).length;
  return new Map(genreCounts(songs).map((c) => [genreKey(c.ref.name), tagged ? c.n / tagged : 0]));
}

/**
 * The genres to build the radio from: the seed's own (for a song or album), trimmed to the ones
 * most typical of the artist; for an artist, the genres most common on their songs.
 */
export function coreGenres(seed: Item, artistSongs: Item[]): GenreRef[] {
  const own = seed.Type === 'MusicArtist' ? [] : itemGenres(seed);
  const typical = typicalGenres(artistSongs);
  if (!own.length) return (typical.length ? typical : itemGenres(seed)).slice(0, MAX_GENRES);
  if (own.length <= MAX_GENRES) return own;
  const rank = new Map(typical.map((g, i) => [genreKey(g.name), i]));
  return [...own]
    .map((g, i) => ({ g, r: rank.get(genreKey(g.name)) ?? typical.length + i }))
    .sort((a, b) => a.r - b.r)
    .slice(0, MAX_GENRES)
    .map((x) => x.g);
}

function shuffle<T>(list: T[]): T[] {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * Songs sharing more of the seed's genres come first; among songs sharing the same number, those
 * in genres more typical of the seed artist (`shares`) come first. Random order within each level.
 * Songs sharing no genre are dropped.
 */
export function rankByGenreOverlap(songs: Item[], genres: GenreRef[], shares: Map<string, number> = new Map()): Item[] {
  const wanted = new Set(genres.map((g) => genreKey(g.name)));
  const tiers = new Map<number, Item[]>();
  for (const s of songs) {
    const shared = [...new Set((s.Genres ?? []).map(genreKey))].filter((g) => wanted.has(g));
    if (!shared.length) continue;
    // Each shared genre counts 1, plus up to 1 for how typical it is; halves keep the levels coarse.
    const score = Math.round(shared.reduce((sum, g) => sum + 1 + (shares.get(g) ?? 0), 0) * 2) / 2;
    tiers.set(score, [...(tiers.get(score) ?? []), s]);
  }
  return [...tiers.keys()].sort((a, b) => b - a).flatMap((k) => shuffle(tiers.get(k)!));
}

/**
 * Seed first, then two of the artist's songs, then two similar songs for every one of the
 * artist's, then whatever is left of either, then filler. No repeats (same id, or same title by
 * the same artist, as with a song on both an album and a compilation). Capped at `size`.
 */
export function blendRadio(parts: { first?: Track; artist: Track[]; similar: Track[]; filler?: Track[] }, size = RADIO_SIZE): Track[] {
  const out: Track[] = [];
  const seen = new Set<string>();
  const add = (t: Track | undefined, keepInterlude = false) => {
    if (!t || out.length >= size || (!keepInterlude && notForMixes(t))) return;
    const keys = [idKey(t.id), `${t.name.trim().toLowerCase()}\u0000${t.artist.trim().toLowerCase()}`];
    if (keys.some((k) => seen.has(k))) return;
    keys.forEach((k) => seen.add(k));
    out.push(t);
  };
  add(parts.first, true); // the song you picked always plays
  const artist = [...parts.artist];
  const similar = [...parts.similar];
  add(artist.shift());
  add(artist.shift());
  while (artist.length || similar.length) {
    add(similar.shift());
    add(similar.shift());
    add(artist.shift());
  }
  (parts.filler ?? []).forEach((t) => add(t));
  return out;
}

const settledItems = (r: PromiseSettledResult<{ Items: Item[] }> | undefined) => (r?.status === 'fulfilled' ? r.value.Items ?? [] : []);

async function buildRadio(seedId: string, firstTrack?: Track): Promise<Track[]> {
  // 1. The seed itself: its type, genres and artists.
  let seed: Item | undefined;
  try {
    seed = await music.item(seedId);
  } catch {
    seed = undefined;
  }
  const musicSeed = seed && ['Audio', 'MusicAlbum', 'MusicArtist'].includes(seed.Type);
  if (!seed || !musicSeed) {
    // Playlists, genres or an unreadable seed: Jellyfin's mix, as before.
    const mix = (await music.instantMix(seedId)).Items.map(toTrack);
    return blendRadio({ first: firstTrack, artist: [], similar: [], filler: mix });
  }

  const first = firstTrack ?? (seed.Type === 'Audio' ? toTrack(seed) : undefined);
  const artistIds = seedArtistIds(seed);
  const exclude = new Set([idKey(seed.Id), ...(first ? [idKey(first.id)] : [])]);
  const notSeed = (i: Item) => !exclude.has(idKey(i.Id));

  // Ask the Twuanflix server for Last.fm-similar songs while the artist's songs load.
  const serverSimilar = twuanflixConfigured()
    ? twuanflix.radioSimilar(seed.Id).then((r) => r.similar, () => [] as Item[])
    : Promise.resolve([] as Item[]);

  // 2. The artist's songs, and (when the seed already has few enough genres) similar songs, in parallel.
  const ownGenres = seed.Type === 'MusicArtist' ? [] : itemGenres(seed);
  const genresKnownUpFront = ownGenres.length > 0 && ownGenres.length <= MAX_GENRES;
  const [artistRes, earlyGenreRes] = await Promise.allSettled([
    artistIds.length ? music.randomArtistSongs(artistIds, ARTIST_SAMPLE) : Promise.resolve({ Items: [] as Item[] }),
    genresKnownUpFront
      ? music.randomGenreSongs(ownGenres, { excludeArtistIds: artistIds, limit: GENRE_SAMPLE })
      : Promise.resolve(undefined),
  ]);
  const artistSongs = settledItems(artistRes).filter(notSeed);

  // Last.fm matches (already best first) always lead; genre picks only top them up when there are few.
  const smart = (await serverSimilar).filter(notSeed);
  if (smart.length >= MIN_SERVER_SIMILAR) {
    return blendRadio({ first, artist: shuffle(artistSongs).map(toTrack), similar: smart.map(toTrack) });
  }

  const genres = genresKnownUpFront ? ownGenres : coreGenres(seed, artistSongs);

  // 3. Similar songs, once we know which genres to ask for.
  let genreRes: PromiseSettledResult<{ Items: Item[] }> | undefined;
  if (genresKnownUpFront) genreRes = earlyGenreRes as PromiseSettledResult<{ Items: Item[] }>;
  else if (genres.length) {
    [genreRes] = await Promise.allSettled([music.randomGenreSongs(genres, { excludeArtistIds: artistIds, limit: GENRE_SAMPLE })]);
  }
  const shares = genreShares(artistSongs);
  const similar = [
    ...smart,
    ...rankByGenreOverlap(shareSpecificGenre(settledItems(genreRes).filter(notSeed), genres), genres, shares),
  ];

  // 4. InstantMix only when there's nothing better: no genres anywhere, or the genre query failed.
  //    With known genres its songs are kept only if they share one.
  let mixRes: PromiseSettledResult<{ Items: Item[] }> | undefined;
  if (!genres.length || genreRes?.status === 'rejected') [mixRes] = await Promise.allSettled([music.instantMix(seedId)]);
  const mix = settledItems(mixRes).filter(notSeed);
  const filler = genres.length ? rankByGenreOverlap(shareSpecificGenre(mix, genres), genres, shares) : mix;

  // Nothing found because the server couldn't be reached: report that, not "nothing similar".
  if (!artistSongs.length && !similar.length && !filler.length) {
    const failed = [artistRes, genreRes, mixRes].find((r) => r?.status === 'rejected') as PromiseRejectedResult | undefined;
    if (failed) throw failed.reason;
  }

  return blendRadio({
    first,
    artist: shuffle(artistSongs).map(toTrack),
    similar: similar.map(toTrack),
    filler: filler.map(toTrack),
  });
}

let radioSeq = 0;

const viewOf = (s: ReturnType<typeof usePlayer.getState>): QueueView => ({
  ids: s.queue.map((e) => e.id),
  uids: s.queue.map((e) => e.uid),
  index: s.index,
  playing: s.playing,
  position: s.position,
  duration: s.duration,
  repeat: s.repeat,
  source: s.source,
  ended: player.ended(),
});

/**
 * Radio from a song, album or artist. Throws EmptyMixError if Jellyfin finds nothing similar.
 * Builds the radio and plays it. Building can take a few seconds; if the person starts something else
 * meanwhile (Play on an album, or another radio), that wins and this one is dropped quietly.
 * Returns false when it was dropped.
 *
 * Started from the song that is already in the player, that song is left alone: it keeps playing
 * where it is and the radio follows it (or the radio's next song starts, if it had already ended).
 */
export async function startRadio(seed: { id: string; name: string }, opts: { firstTrack?: Track; openPlayer?: boolean } = {}) {
  const mine = ++radioSeq;
  const generation = player.playGeneration();
  // Disliked songs and artists stay out; a song the person picked to start from always plays first.
  // (Started from an artist's own page, the seed is that artist, who stays even when disliked.)
  const tracks = await withoutDisliked(await buildRadio(seed.id, opts.firstTrack), Boolean(opts.firstTrack), seed.id);
  if (mine !== radioSeq || generation !== player.playGeneration()) return false;
  if (!tracks.length) throw new EmptyMixError();
  const source = `Radio: ${seed.name}`;
  const how = radioStart(viewOf(usePlayer.getState()), opts.firstTrack?.id, player.dormant());
  const rest = tracks.slice(1);
  if (how !== 'restart' && tracks[0]?.id === opts.firstTrack?.id && rest.length) player.continueWith(rest, { source, startNext: how === 'skip' });
  else player.play(tracks, 0, { source });
  if (opts.openPlayer !== false) router.push('/player');
  return true;
}

// Music carries on: when the last song of a queue is playing (a single, the end of an album or
// playlist), radio from that song is added after it, as Up next shows. Not with repeat on, and not
// for the DJ, which tops itself up, not after Clear in Up next, and not when Settings › Playback ›
// Keep music playing is off. Offline or nothing similar: the
// queue just ends, as before.
let triedUid: string | null = null;
/** Set while another device's queue is in charge of this player (the TV app playing a phone's cast: tv/lib/castMusic.ts). */
export const radioHold = { on: false };
/** The first added song's queue slot: when it starts, Now Playing says "Radio: …". */
let carryOn: { uid: string; source: string } | null = null;

usePlayer.subscribe((state) => {
  if (carryOn && state.queue[state.index]?.uid === carryOn.uid) {
    const { source } = carryOn;
    carryOn = null;
    usePlayer.setState({ source });
  }
  // Cheap checks first: this runs on every tick of the song's clock.
  if (!state.playing || state.index !== state.queue.length - 1 || state.queue[state.index]?.uid === triedUid) return;
  const uid = continueFrom(viewOf(state), { djSource: DJ_SOURCE, triedUid, dormant: player.dormant(), endsAfterUid: player.endsAfter(), off: radioHold.on || !useSettings.getState().keepPlaying });
  if (!uid) return;
  triedUid = uid;
  const last = state.queue[state.index];
  const generation = player.playGeneration();
  buildRadio(last.id, last)
    .then((built) => withoutDisliked(built, true, last.id))
    .then((tracks) => {
      const now = usePlayer.getState();
      // Only if that song is still the last one and nothing else was started or queued meanwhile.
      if (generation !== player.playGeneration() || now.repeat !== 'none' || now.queue[now.queue.length - 1]?.uid !== uid || now.index !== now.queue.length - 1 || player.endsAfter() === uid || !useSettings.getState().keepPlaying) return;
      const rest = tracks.filter((t) => idKey(t.id) !== idKey(last.id));
      if (!rest.length) return;
      const source = `Radio: ${last.name}`;
      const ended = endedAtLast(viewOf(now));
      player.appendToEnd(rest);
      const first = usePlayer.getState().queue[now.queue.length];
      // A queue of just that song is a radio from now on; after an album, once its first song starts.
      if (now.queue.length === 1) usePlayer.setState({ source });
      else if (first) carryOn = { uid: first.uid, source };
      // The song ended while the radio was still loading: start its first song now.
      if (ended && first) player.skipTo(now.queue.length);
    })
    .catch(() => undefined);
});
