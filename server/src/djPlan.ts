// The DJ's knobs and its pure rules (no database or Jellyfin), so they can be tested on their own.
// dj.ts walks the chain of artists and fetches songs; this file decides how many songs, which ones,
// and in what order. Every tuning number lives in DJ below.

export const DJ = {
  /** Songs in a set. */
  setLength: 30,
  /** Collect this many more songs than a set needs: some second songs get dropped to keep the spacing. */
  gatherExtra: 8,
  /** Up to this many songs per artist in a set. */
  maxSongsPerArtist: 2,
  /** Chance an artist gets just one song. */
  singleSongChance: 0.3,
  /** At least this many other songs between an artist's two songs (so never A, B, A). */
  minGap: 6,
  /** The gap is one of these, chosen per artist, so it varies (6, 9, 12 songs between). */
  gapChoices: [6, 9, 12],
  /** A second song this many places past its gap goes next, before it's too late to fit. */
  overdueSlack: 3,
  /** Songs are woven from this many neighbouring artists in the chain (closest sound next). */
  weaveWindow: 6,
  /** Most artists the chain visits in one set. */
  maxHops: 60,
  /**
   * Songs in a row from one genre family before the DJ moves to another (Spotify-DJ style stretches),
   * picked per stretch so it varies. A stretch ends early when that family runs out around here.
   */
  runSongs: [6, 8, 10, 12],
  /** How often the DJ goes back to one of your favourites in the current genre instead of following the chain. */
  homeChance: 0.3,
  /** Favourites the DJ goes back to: the person's most played artists. */
  favourites: 20,
  /** More (artist or family) comes up about this many times as often, as a favourite and as the next artist. */
  moreWeight: 2,
  /**
   * Less (family, artist or song) comes up about this share as often as Normal: as a favourite and as the
   * next artist in the DJ, and as the chance a song stays in daily mixes, Discover, radio and (in the app)
   * Shuffle all. Mixes and Discover never start from a Less family or artist.
   */
  lessWeight: 0.5,
  /** Share of artists from the person's most played, per DJ card choice (the rest: owned but rarely or never played). */
  familiarShare: { familiar: 0.8, mixed: 0.5, discover: 0.2 } as Record<DjMode, number>,
  /** A song played this many times or fewer counts as "rarely played" (deeper cuts). */
  rarelyPlayed: 2,
  /** An artist's familiar song comes from their this-many most played. */
  familiarSongPool: 5,
  /** Songs fetched per artist (most played first). */
  songsPerArtist: 60,
  /** Weights for the next artist: owned Last.fm match × match (× topBoost for a favourite), same family. */
  next: { topBoost: 1.5, sameFamilyTop: 0.3, sameFamilyLibrary: 0.12 },
  /** A song waits this long before the DJ plays it again (unless a set would run short). */
  historyDays: 7,
  /** Artists from about the last three sets are skipped while there are others to go to. */
  recentArtists: 40,
  /**
   * Moods by measured tempo, loudness, busyness and energy (sound.ts moodRankOf: 0 calmest..1 liveliest
   * across the analysed library). Chill = the calmest 40%, Upbeat = the liveliest 40%. With fewer than
   * minSongs, the mood widens step by step to the nearest songs.
   */
  mood: { chillMax: 0.4, upbeatMin: 0.6, widenSteps: [0, 0.1, 0.2, 0.3, 0.45, 0.6], minSongs: 12 },
};

export type DjMode = 'familiar' | 'mixed' | 'discover';
export type DjMood = 'any' | 'chill' | 'upbeat';
export const DJ_MODES: DjMode[] = ['familiar', 'mixed', 'discover'];
export const DJ_MOODS: DjMood[] = ['any', 'chill', 'upbeat'];

/**
 * Small seedable random generator, 0..1: the seed is hashed (FNV-1a, then murmur's finaliser so
 * similar seeds start far apart) into mulberry32.
 */
export function seededRandom(seed: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  h ^= h >>> 16;
  h = Math.imul(h, 2246822507);
  h ^= h >>> 13;
  h = Math.imul(h, 3266489909);
  h ^= h >>> 16;
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function weightedPick<T>(items: T[], weight: (t: T) => number, rng: () => number): T | undefined {
  if (!items.length) return undefined;
  const total = items.reduce((n, t) => n + Math.max(weight(t), 0), 0);
  if (total <= 0) return items[Math.floor(rng() * items.length)];
  let r = rng() * total;
  for (const t of items) {
    r -= Math.max(weight(t), 0);
    if (r <= 0) return t;
  }
  return items[items.length - 1];
}

// ---- Moods ----

// ---- Genre stretches ----

/** How many songs the next stretch of one genre family plays (one of DJ.runSongs). */
export const runLength = (rng: () => number) => DJ.runSongs[Math.floor(rng() * DJ.runSongs.length)];

/** Whether a song's mood rank fits the mood at this widening step (0 = strict). Unmeasured songs only fit Any. */
export function fitsMood(rank: number | undefined, mood: DjMood, step = 0): boolean {
  if (mood === 'any') return true;
  if (rank === undefined) return false;
  const w = DJ.mood.widenSteps[Math.min(step, DJ.mood.widenSteps.length - 1)];
  return mood === 'chill' ? rank <= DJ.mood.chillMax + w : rank >= DJ.mood.upbeatMin - w;
}

/** Whether the song is only in because the mood widened (outside the strict mood). */
export const widenedForMood = (rank: number | undefined, mood: DjMood) => mood !== 'any' && !fitsMood(rank, mood, 0);

// ---- Deeper cuts ----

/**
 * An artist's songs for the set: the first from their most played, the second rarely or never played
 * (DJ.rarelyPlayed or fewer plays). `pool` is the artist's eligible songs; `want` is 1 or 2.
 */
export function pickArtistSongs<T>(pool: T[], want: number, plays: (t: T) => number, rng: () => number): T[] {
  const left = [...pool];
  const take = (t: T | undefined) => {
    if (t === undefined) return;
    left.splice(left.indexOf(t), 1);
    picks.push(t);
  };
  const picks: T[] = [];
  const played = left.filter((t) => plays(t) > 0).sort((a, b) => plays(b) - plays(a));
  // 1. Familiar: one of their few most played (never-played artists: any of their songs).
  take(played.length ? weightedPick(played.slice(0, DJ.familiarSongPool), (t) => 1 + Math.sqrt(plays(t)), rng) : left[Math.floor(rng() * left.length)]);
  if (want < 2 || !left.length) return picks;
  // 2. Deeper cut: rarely or never played; else the least played of what's left.
  const rare = left.filter((t) => plays(t) <= DJ.rarelyPlayed);
  if (rare.length) take(rare[Math.floor(rng() * rare.length)]);
  else take([...left].sort((a, b) => plays(a) - plays(b))[0]);
  return picks;
}

// ---- Spacing and weaving ----

export interface PlanGroup<T> {
  key: string;
  artist: string;
  reason: string;
  /** 1 or 2 songs: the first plays when the artist comes in, the second after a gap. */
  picks: T[];
}

export interface PlanSegment {
  start: number;
  artist: string;
  reason: string;
}

/**
 * Orders the chain's songs into a set:
 * - artists come in roughly in chain order, from a window of DJ.weaveWindow neighbouring artists;
 * - each next song is the one that sounds closest to the last (when every candidate was analysed);
 * - an artist's second song comes at least DJ.minGap songs later, at a gap picked from DJ.gapChoices
 *   (so it varies); in a short stretch where that gap can't fit, a random gap that does (still at least
 *   DJ.minGap); never A, B, A;
 * - `after`: the song that played just before (the end of the last stretch), so the first song sounds
 *   close to it;
 * - when there's no room left for a second song with its gap, it's dropped rather than squeezed in.
 */
export function scheduleSet<T>(
  groups: PlanGroup<T>[],
  o: {
    length?: number;
    rng: () => number;
    after?: T;
    soundOf?: (t: T) => Float64Array | undefined;
    distance?: (a: Float64Array, b: Float64Array) => number;
  },
): { tracks: T[]; segments: PlanSegment[]; artistOf: string[] } {
  const length = o.length ?? DJ.setLength;
  const queue = groups.filter((g) => g.picks.length).map((g) => ({ ...g, picks: g.picks.slice(0, DJ.maxSongsPerArtist) }));
  const starters: typeof queue = [];
  const pending: { g: (typeof queue)[number]; song: T; firstPos: number; gap: number }[] = [];
  const tracks: T[] = [];
  const artistOf: string[] = [];
  const segments: PlanSegment[] = [];

  while (tracks.length < length) {
    while (starters.length < DJ.weaveWindow && queue.length) starters.push(queue.shift()!);
    const pos = tracks.length;
    const between = (p: (typeof pending)[number]) => pos - p.firstPos - 1;
    const due = pending.filter((p) => between(p) >= p.gap).sort((a, b) => between(b) - b.gap - (between(a) - a.gap) || a.firstPos - b.firstPos);
    const overdue = due.filter((p) => between(p) - p.gap >= DJ.overdueSlack);
    type Cand = { kind: 'first'; g: (typeof queue)[number]; song: T } | { kind: 'second'; p: (typeof pending)[number]; song: T };
    let cands: Cand[] = overdue.length
      ? overdue.map((p) => ({ kind: 'second' as const, p, song: p.song }))
      : [...due.map((p) => ({ kind: 'second' as const, p, song: p.song })), ...starters.map((g) => ({ kind: 'first' as const, g, song: g.picks[0] }))];
    // Never the artist of the last DJ.minGap songs (a first song's artist hasn't played yet; this is a guard).
    const recent = new Set(artistOf.slice(-DJ.minGap));
    cands = cands.filter((c) => !recent.has(c.kind === 'first' ? c.g.key : c.p.g.key));
    // Nothing else to play: a second song whose chosen gap hasn't come yet may still go, as long as it
    // keeps at least DJ.minGap songs between (the gap shortens toward the minimum, never below it).
    if (!cands.length) {
      cands = pending
        .filter((p) => between(p) >= DJ.minGap && !recent.has(p.g.key))
        .sort((a, b) => a.firstPos - b.firstPos)
        .map((p) => ({ kind: 'second' as const, p, song: p.song }));
    }
    if (!cands.length) break; // only second songs that would come too soon: drop them

    let pick = cands[0];
    const before = pos ? tracks[pos - 1] : o.after;
    const prev = before !== undefined && o.soundOf ? o.soundOf(before) : undefined;
    if (prev && o.distance && cands.length > 1) {
      const scored = cands.map((c) => ({ c, s: o.soundOf!(c.song) }));
      if (scored.every((x) => x.s)) pick = scored.sort((a, b) => o.distance!(prev, a.s!) - o.distance!(prev, b.s!))[0].c;
    }

    if (pick.kind === 'first') {
      const g = pick.g;
      starters.splice(starters.indexOf(g), 1);
      segments.push({ start: pos, artist: g.artist, reason: g.reason });
      tracks.push(g.picks[0]);
      artistOf.push(g.key);
      if (g.picks[1] !== undefined) {
        let gap = Math.max(DJ.gapChoices[Math.floor(o.rng() * DJ.gapChoices.length)], DJ.minGap);
        // Most songs that can still come between before the set (or stretch) ends.
        const room = length - pos - 2;
        if (gap > room && room >= DJ.minGap) gap = DJ.minGap + Math.floor(o.rng() * (room - DJ.minGap + 1));
        pending.push({ g, song: g.picks[1], firstPos: pos, gap });
      }
    } else {
      pending.splice(pending.indexOf(pick.p), 1);
      tracks.push(pick.song);
      artistOf.push(pick.p.g.key);
    }
  }
  return { tracks, segments, artistOf };
}
