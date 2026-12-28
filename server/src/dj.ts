// The DJ (silent): a set that moves through the music you like in stretches of one genre family (6 to 12
// songs, Spotify-DJ style), one or two songs per artist, each next artist related to the last ("similar
// artists" you own, from Last.fm or ListenBrainz: similar.ts; else your artists in the same genre), now
// and then coming back to one of your favourites in that genre. Then it changes genre, often through a
// similar artist that bridges the two. Different every time it's started.
// Genres go by album (genreBook.ts): a stretch takes only songs whose album is in its family, so an
// artist with one punk album can come up in a punk stretch with that album, and not with the rest.
//
// Everything is fetched as the user, so it only uses music they can see. It follows Your music taste
// (disliked families, artists and songs never play; More comes up about twice as often, Less about half
// as often), remembers what it played each person for a week (in the database), and follows the DJ
// card's Familiar / Mixed / Discover and Any / Chill / Upbeat. The knobs are in djPlan.ts (DJ); no learning from skips.
import type { TwuanflixUser } from './jellyfin.js';
import { DJ, fitsMood, pickArtistSongs, runLength, scheduleSet, seededRandom, weightedPick, widenedForMood, type DjMode, type DjMood, type PlanGroup } from './djPlan.js';
import { familyByKey } from './genres.js';
import { artistKey } from './lastfm.js';
import { similarArtists } from './similar.js';
import { distance, moodRankOf } from './sound.js';
import { notForMixes, listeningProfile, soundOfTrack, plays, primaryArtist, type MixTrack, type TopArtist } from './mixes.js';
import { djHistory, recentDjArtists, recordDjPlays, tasteSettings } from './taste.js';
import { normId } from './tasteRules.js';

export interface DjSegment {
  /** Index in `tracks` where this artist's songs start. */
  start: number;
  artist: string;
  /** Why this artist: "One you play a lot", "Similar to Radiohead", "Something new for you", "You asked for more Metal". */
  reason: string;
}

export const NOTHING_LEFT = 'Nothing left to play. Change your music taste to bring some back.';

export interface DjResponse {
  tracks: MixTrack[];
  segments: DjSegment[];
  /** Artist id to pass back as ?after= for more. */
  lastArtistId?: string;
  similarity: boolean;
  /** Whether this person has seen Your music taste (the first DJ tap opens it instead of playing). */
  tasteSeen: boolean;
  /** The DJ card choices this set followed. */
  settings: { mode: DjMode; mood: DjMood };
  /** Everything is left out by Your music taste: show `message`. */
  nothingLeft?: boolean;
  message?: string;
  /** Too few songs fit the mood, so it widened to the nearest ones; `note` says so. */
  moodWidened?: boolean;
  note?: string;
  /** Per-song reason lines that override the segment's (songs that are only in because the mood widened). */
  trackReasons?: Record<string, string>;
}

// Tests set DJ_RANDOM_SEED so sets are repeatable; otherwise every set is random.
const seedCounters = new Map<string, number>();
function djRandom(userId: string): () => number {
  const seed = process.env.DJ_RANDOM_SEED;
  if (!seed) return Math.random;
  const n = seedCounters.get(userId) ?? 0;
  seedCounters.set(userId, n + 1);
  return seededRandom(`${seed}:${userId}:${n}`);
}

type Artist = { Id: string; Name: string };
type Visit = { artist: Artist; reason: string };

/**
 * How long one set waits for similar artists in all (new lookups take about a second each, and a set asks
 * for 20 or more). Past that the set goes on by genre; the lookups finish in the background for next time.
 */
const SIMILAR_WAIT_MS = 4000;

const widenNote = (mood: DjMood) =>
  mood === 'chill' ? 'Not many chill songs here, so some are livelier' : 'Not many upbeat songs here, so some are calmer';

export async function buildDj(user: TwuanflixUser, opts: { after?: string } = {}): Promise<DjResponse> {
  const rng = djRandom(user.id);
  const settings = tasteSettings(user.id);
  const base = { tasteSeen: settings.seen, settings: { mode: settings.mode, mood: settings.mood } };
  const { songs, top, rawTop, libraryArtists, taste, familyOfArtist, resolver, artistIdsOf } = await listeningProfile(user);
  const nothingLeft = (): DjResponse => ({ tracks: [], segments: [], similarity: false, ...base, nothingLeft: true, message: NOTHING_LEFT });
  if (!top.length) return taste.hasDislikes && (rawTop.length || libraryArtists.size) ? nothingLeft() : { tracks: [], segments: [], similarity: false, ...base };

  const { mode, mood } = settings;
  const history = djHistory(user.id);
  const recentArtistKeys = new Set(recentDjArtists(user.id));
  // "Most played": the person's top artists from plays and favorites. Everyone else they own is
  // "rarely or never played" (Discover).
  const familiarKeys = new Set(rawTop.map((a) => artistKey(a.name)));
  const topByKey = new Map(top.map((a) => [artistKey(a.name), a]));
  const weightOf = (key: string) => taste.weightOf(key, familyOfArtist(key));
  /** Prefer artists not heard in the last few sets; fall back to all of them rather than stop. */
  const fresh = <T>(list: T[], keyOf: (t: T) => string) => {
    const unheard = list.filter((x) => !recentArtistKeys.has(keyOf(x)));
    return unheard.length ? unheard : list;
  };
  let usedSimilarity = false;
  let similarWaitLeft = SIMILAR_WAIT_MS;
  const similarTo = async (a: Artist) => {
    const started = Date.now();
    let timer: NodeJS.Timeout | undefined;
    const list = await Promise.race([
      similarArtists(a.Name, libraryArtists.get(artistKey(a.Name))?.mbid),
      new Promise<[]>((r) => (timer = setTimeout(() => r([]), Math.max(similarWaitLeft, 50)))), // saved answers come well within 50 ms
    ]);
    clearTimeout(timer);
    similarWaitLeft -= Date.now() - started;
    return list;
  };

  /**
   * The reason line for an artist: More first, then "Something new for you", else how they were reached.
   * Less never gives a reason of its own (no "You asked for more" for it).
   */
  function reasonFor(key: string, name: string, how: string): string {
    const more = taste.moreSource(key, familyOfArtist(key));
    if (more === 'artist') return `You asked for more ${name}`;
    if (more === 'family') return `You asked for more ${familyByKey(familyOfArtist(key) ?? '')?.name ?? name}`;
    if (!familiarKeys.has(key)) return 'Something new for you';
    return how;
  }

  // Songs per artist, fetched once per set (a wider mood re-walks the chain without fetching again).
  const songCache = new Map<string, Promise<MixTrack[]>>();
  const artistSongs = (artist: Artist) => {
    const key = artistKey(artist.Name);
    let p = songCache.get(key);
    if (!p) {
      // Only songs where this is the main artist (not compilations, not features; a combined credit
      // counts as its first known artist), and not left out. A song on Less stays about half the time
      // (the artist's and family's Less already weigh how often the artist comes up).
      p = songs({ ArtistIds: artistIdsOf(artist), SortBy: 'PlayCount,SortName', SortOrder: 'Descending', Limit: String(DJ.songsPerArtist) })
        .catch(() => [] as MixTrack[])
        .then((list) =>
          list.filter((t) => artistKey(primaryArtist(t, resolver)?.Name ?? '') === key && !notForMixes(t) && taste.keepTrack(t, familyOfArtist, rng, false)),
        );
      songCache.set(key, p);
    }
    return p;
  };
  const rankCache = new Map<string, number | undefined>();
  const rankOf = (t: MixTrack) => {
    if (!rankCache.has(t.Id)) rankCache.set(t.Id, moodRankOf({ title: t.Name, album: t.Album, albumArtist: t.AlbumArtist, artist: t.Artists?.[0] ?? primaryArtist(t)?.Name }));
    return rankCache.get(t.Id);
  };

  /** An artist's main genre family (artists with no family share 'other'). Stretches stay in one. */
  const famOf = (key: string) => familyOfArtist(key) ?? 'other';
  /** Whether an artist has music in a family: their main family, or one of their albums' (genreBook.ts). */
  const inFamily = (key: string, fam: string) => famOf(key) === fam || (fam !== 'other' && Boolean(libraryArtists.get(key)?.families.has(fam)));
  /** The family a song counts in: its album's, for an artist with families; else the artist's. */
  const songFamily = (key: string, t: MixTrack) => (libraryArtists.get(key)?.families.size ? familyOfArtist(key, t) : undefined) ?? famOf(key);

  /** One walk along the chain, taking songs that fit the mood at widening `step`. */
  async function walk(step: number) {
    const visited = new Set<string>();
    /** Where the next artist may come from: one family (inside a stretch), or not these families (a change). */
    type Within = { stay?: string; leave?: Set<string> };
    const within = (key: string, w: Within) => (w.stay !== undefined ? inFamily(key, w.stay) : !w.leave?.has(famOf(key)));

    /**
     * Artists to go to next from `from`, with a weight: owned similar artists, then artists in `family`
     * (the stretch's; else `from`'s own).
     */
    async function nextFrom(from: Artist, family = familyOfArtist(artistKey(from.Name))): Promise<{ artist: Artist; weight: number; how: string }[]> {
      const out = new Map<string, { artist: Artist; weight: number; how: string }>();
      const add = (artist: Artist, w: number) => {
        const key = artistKey(artist.Name);
        const boost = weightOf(key); // 0 = left out by Your music taste; about 2 for More
        if (visited.has(key) || out.has(key) || boost <= 0) return;
        out.set(key, { artist, weight: w * boost, how: `Similar to ${from.Name}` });
      };
      for (const s of await similarTo(from)) {
        const owned = libraryArtists.get(artistKey(s.name));
        if (!owned || visited.has(artistKey(owned.Name))) continue;
        usedSimilarity = true;
        // Artists they already love get a nudge, but unknown-to-them similar artists still come up.
        add(owned, s.match * (topByKey.has(artistKey(owned.Name)) ? DJ.next.topBoost : 1));
      }
      // Same genre family: their own top artists first, then anyone in the library with music in it.
      if (family && family !== 'other') {
        for (const a of top) if (inFamily(artistKey(a.name), family)) add({ Id: a.id, Name: a.name }, DJ.next.sameFamilyTop);
        for (const a of libraryArtists.values()) if (a.families.has(family)) add(a, DJ.next.sameFamilyLibrary);
      }
      return [...out.values()];
    }
    /** Of these options, prefer artists not heard in the last few sets. */
    const unheard = (list: Awaited<ReturnType<typeof nextFrom>>) => fresh(list, (o) => artistKey(o.artist.Name));

    /** One of their favourites, in the current stretch's family (a smaller genre: any of their top artists in it). */
    const favourite = (w: Within = {}): Visit | undefined => {
      const ok = (a: TopArtist) => !visited.has(artistKey(a.name)) && within(artistKey(a.name), w);
      let pool = top.slice(0, DJ.favourites).filter(ok);
      if (!pool.length) pool = top.filter(ok);
      const left = fresh(pool, (a) => artistKey(a.name));
      // More counts about double (boost), on top of how much they play them.
      const a = weightedPick(left, (x: TopArtist) => Math.sqrt(x.score) * (x.boost ?? 1), rng);
      return a ? { artist: { Id: a.id, Name: a.name }, reason: reasonFor(artistKey(a.name), a.name, 'One you play a lot') } : undefined;
    };

    /**
     * Next artist, from where `w` allows. Familiar / Mixed / Discover decides how often it's one of the
     * most played (8, 5 or 2 in 10); the rest are owned artists they rarely or never play, still following the chain.
     */
    async function next(from: Artist, w: Within): Promise<Visit | undefined> {
      const familiar = rng() < DJ.familiarShare[mode];
      const home = familiar && rng() < DJ.homeChance ? favourite(w) : undefined;
      if (home) return home;
      const options = (await nextFrom(from, w.stay)).filter((o) => within(artistKey(o.artist.Name), w));
      const visit = (o?: (typeof options)[number]): Visit | undefined =>
        o && { artist: o.artist, reason: reasonFor(artistKey(o.artist.Name), o.artist.Name, o.how) };
      const bucket = unheard(options.filter((o) => familiarKeys.has(artistKey(o.artist.Name)) === familiar));
      const pick = visit(weightedPick(bucket, (o) => o.weight, rng));
      if (pick) return pick;
      // That kind has run out around here. Familiar: back to a favourite. Discover: a new artist close
      // to one of their favourites, else whatever follows. Only stop when there's nowhere left to go.
      if (familiar) return favourite(w) ?? visit(weightedPick(unheard(options), (o) => o.weight, rng));
      const favs = top.slice(0, DJ.favourites).filter((a) => within(artistKey(a.name), w));
      for (const fav of fresh(favs, (a) => artistKey(a.name)).sort(() => rng() - 0.5)) {
        const around = unheard(
          (await nextFrom({ Id: fav.id, Name: fav.name }, w.stay)).filter((o) => !familiarKeys.has(artistKey(o.artist.Name)) && within(artistKey(o.artist.Name), w)),
        );
        const near = visit(weightedPick(around, (o) => o.weight, rng));
        if (near) return near;
      }
      return visit(weightedPick(unheard(options), (o) => o.weight, rng)) ?? favourite(w);
    }

    /**
     * A change of genre: an artist outside the stretch that just ended (and, if there's anywhere else to
     * go, the one before it), often a Last.fm match that bridges the two. Nowhere else: carry on anywhere.
     */
    async function change(from: Artist, leaving: string[]): Promise<Visit | undefined> {
      return (
        (await next(from, { leave: new Set(leaving) })) ??
        (leaving.length > 1 ? await next(from, { leave: new Set(leaving.slice(0, 1)) }) : undefined) ??
        (await next(from, {}))
      );
    }

    type Waiting = { t: MixTrack; at: number; key: string; artist: string; reason: string };
    type Planned = ReturnType<typeof scheduleSet<MixTrack>>;
    /** A stretch of one genre family: its artists' songs, scheduled on their own once there are enough. */
    interface Run {
      family: string;
      target: number;
      groups: PlanGroup<MixTrack>[];
      spares: { g: PlanGroup<MixTrack>; t: MixTrack }[];
      waiting: Map<string, Waiting>;
      picked: number;
      /** The song before this stretch, so its first song sounds close to it. */
      after?: MixTrack;
      planned?: Planned;
    }
    const runs: Run[] = [];
    const chosen = new Set<string>();
    const fits = (t: MixTrack) => fitsMood(rankOf(t), mood, step);
    let total = 0;
    let lastTrack: MixTrack | undefined;

    const startRun = (family: string): Run => {
      const r: Run = { family, target: Math.min(runLength(rng), DJ.setLength - total), groups: [], spares: [], waiting: new Map(), picked: 0, after: lastTrack };
      runs.push(r);
      return r;
    };
    const plan = (r: Run) => scheduleSet(r.groups, { length: r.target, rng, soundOf: soundOfTrack, distance, after: r.after });
    /** The stretch's songs in order, once they fill it (second songs that can't keep their gap inside it are dropped). */
    const full = (r: Run): Planned | undefined => {
      if (r.picked < r.target) return undefined;
      const p = plan(r);
      return p.tracks.length >= r.target ? p : undefined;
    };
    const finish = (r: Run, planned: Planned) => {
      r.planned = planned;
      total += planned.tracks.length;
      lastTrack = planned.tracks.at(-1) ?? lastTrack;
    };
    const add = (r: Run, g: PlanGroup<MixTrack>, t: MixTrack) => {
      g.picks.push(t);
      chosen.add(t.Id);
      r.picked++;
      return full(r);
    };
    /**
     * The family ran out before the stretch was full: one-song artists get their second song back first,
     * then this stretch's songs played longest ago come back (still up to 2 per artist).
     */
    const fillAndFinish = (r: Run) => {
      let p: Planned | undefined;
      for (const { g, t } of r.spares) if (!p && !chosen.has(t.Id)) p = add(r, g, t);
      for (const w of [...r.waiting.values()].sort((a, b) => a.at - b.at)) {
        if (p) break;
        if (chosen.has(w.t.Id)) continue;
        let g = r.groups.find((x) => x.key === w.key);
        if (g && g.picks.length >= DJ.maxSongsPerArtist) continue;
        if (!g) r.groups.push((g = { key: w.key, artist: w.artist, reason: w.reason, picks: [] }));
        p = add(r, g, w.t);
      }
      finish(r, p ?? plan(r));
    };

    // Where to start: from the artist the last set ended on, moving to another genre; else one of their favourites.
    let current: Visit | undefined;
    if (opts.after) {
      const known = top.find((a) => normId(a.id) === opts.after) ?? [...libraryArtists.values()].find((a) => normId(a.Id) === opts.after);
      if (known) {
        const from = 'id' in known ? { Id: known.id, Name: known.name } : { Id: known.Id, Name: known.Name };
        visited.add(artistKey(from.Name));
        current = await change(from, [famOf(artistKey(from.Name))]);
      }
    }
    current ??= favourite();

    let run: Run | undefined;
    for (let hop = 0; current && hop < DJ.maxHops && total < DJ.setLength; hop++) {
      const { artist, reason } = current;
      const key = artistKey(artist.Name);
      visited.add(key);
      const r = (run ??= startRun(famOf(key)));
      // Only songs whose album is in the stretch's family.
      const eligible = (await artistSongs(artist)).filter((t) => fits(t) && !chosen.has(t.Id) && songFamily(key, t) === r.family);
      // A song waits a week after the DJ played it; those are kept aside in case the stretch runs short.
      for (const t of eligible) {
        const at = history.get(normId(t.Id));
        if (at !== undefined) r.waiting.set(t.Id, { t, at, key, artist: artist.Name, reason });
      }
      const ready = eligible.filter((t) => !history.has(normId(t.Id)));
      // One of their most played plus a deeper cut; some artists get just one song (the other is kept
      // spare in case the stretch runs short).
      const picks = pickArtistSongs(ready, DJ.maxSongsPerArtist, plays, rng);
      let planned: Planned | undefined;
      if (picks.length) {
        const single = picks.length > 1 && rng() < DJ.singleSongChance;
        const g = { key, artist: artist.Name, reason, picks: single ? picks.slice(0, 1) : picks };
        r.groups.push(g);
        if (single) r.spares.push({ g, t: picks[1] });
        g.picks.forEach((t) => chosen.add(t.Id));
        r.picked += g.picks.length;
        planned = full(r);
      }
      if (planned) finish(r, planned);
      else {
        current = await next(artist, { stay: r.family });
        if (current) continue;
        fillAndFinish(r); // this genre has run out around here
      }
      // The stretch is done: on to another genre.
      run = undefined;
      if (total >= DJ.setLength) break;
      current = await change(artist, [r.family, ...(runs.length > 1 ? [runs[runs.length - 2].family] : [])]);
    }
    if (run) fillAndFinish(run);
    // Nowhere else to go and the set is still short (a small library, or a week of history used it all
    // up): the last stretch takes more of its own songs, the ones played longest ago first.
    const last = runs.at(-1);
    if (last?.planned && total < DJ.setLength) {
      total -= last.planned.tracks.length;
      last.planned = undefined;
      last.target = DJ.setLength - total;
      fillAndFinish(last);
    }

    const tracks: MixTrack[] = [];
    const segments: DjSegment[] = [];
    const lastAt = new Map<string, number>();
    const keyOf = new Map(runs.flatMap((r) => r.groups.flatMap((g) => g.picks.map((t) => [t.Id, g] as const))));
    for (const r of runs) {
      if (!r.planned) continue;
      segments.push(...r.planned.segments.map((s) => ({ ...s, start: s.start + tracks.length })));
      for (const t of r.planned.tracks) {
        lastAt.set(keyOf.get(t.Id)!.key, tracks.length);
        tracks.push(t);
      }
    }
    // Still short with nowhere new to go (a small library): the songs that didn't fit come back as another
    // round of the same stretches, in the same order, each at least DJ.minGap songs after that artist's other one.
    const placed = new Set(tracks.map((t) => t.Id));
    for (const r of runs) {
      if (tracks.length >= DJ.setLength) break;
      const left = r.groups.flatMap((g) => g.picks.filter((t) => !placed.has(t.Id)).map((t) => ({ g, t })));
      left.push(...r.spares.filter(({ t }) => !chosen.has(t.Id)));
      for (const { g, t } of left) {
        if (tracks.length >= DJ.setLength) break;
        const at = lastAt.get(g.key);
        if (at !== undefined && (tracks.length - at - 1 < DJ.minGap || g.picks.filter((x) => placed.has(x.Id)).length >= DJ.maxSongsPerArtist)) continue;
        if (at === undefined) segments.push({ start: tracks.length, artist: g.artist, reason: g.reason });
        if (!g.picks.includes(t)) g.picks.push(t);
        lastAt.set(g.key, tracks.length);
        placed.add(t.Id);
        tracks.push(t);
      }
    }
    return { groups: runs.flatMap((r) => r.groups), tracks, segments, count: tracks.length };
  }

  // Moods: strict first; too few songs and it widens step by step to the nearest songs.
  let walked = await walk(0);
  let step = 0;
  while (mood !== 'any' && walked.count < DJ.mood.minSongs && step < DJ.mood.widenSteps.length - 1) {
    step++;
    walked = await walk(step);
  }

  const { tracks, segments } = walked;
  if (!tracks.length) return taste.hasDislikes ? nothingLeft() : { tracks: [], segments: [], similarity: usedSimilarity, ...base };

  const keyOfTrack = new Map(walked.groups.flatMap((g) => g.picks.map((t) => [t.Id, g.key] as const)));
  recordDjPlays(user.id, tracks.map((t) => ({ id: t.Id, artistKey: keyOfTrack.get(t.Id) ?? artistKey(primaryArtist(t, resolver)?.Name ?? '') })));

  const response: DjResponse = { tracks, segments, similarity: usedSimilarity, ...base };
  // Carry on from whoever actually played last, so the next set doesn't open with the same artist.
  response.lastArtistId = primaryArtist(tracks[tracks.length - 1], resolver)?.Id;
  const widened = tracks.filter((t) => widenedForMood(rankOf(t), mood));
  if (widened.length) {
    response.moodWidened = true;
    response.note = widenNote(mood);
    response.trackReasons = Object.fromEntries(widened.map((t) => [t.Id, response.note!]));
  }
  return response;
}
