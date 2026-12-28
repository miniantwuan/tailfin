// How songs sound (measured by tools/beets/analyze.py in the beets LXC), and ordering songs so each
// one sounds like the one before it: no lo-fi between metal songs, no symphonic metal straight into
// thrash. Songs are matched to Jellyfin by their tags (album artist, album, title), the same tags
// Jellyfin reads, so no file paths or admin access are needed.
import { db } from './db.js';
import { asciiKey } from './names.js';

/** One song's measurements, as the analyser sends them. */
export interface SoundRow {
  path: string;
  title?: string;
  album?: string;
  artist?: string;
  albumArtist?: string;
  duration?: number;
  bpm: number;
  beatConfidence?: number;
  danceability: number;
  loudness: number;
  dynamicComplexity: number;
  onsetRate: number;
  energy?: number;
  brightness: number;
  noisiness: number;
  zcr: number;
  mfcc: number[];
}

/** The tags that identify a song: album artist (or artist), album, title. */
export interface SongTags {
  title?: string;
  album?: string;
  artist?: string;
  albumArtist?: string;
}

// Stored keys (song_sound) were made with the Latin-only key; keep it so they still match.
const norm = (s?: string) => asciiKey(s ?? '');
export const keyOf = (t: SongTags) => `${norm(t.albumArtist || t.artist)}|${norm(t.album)}|${norm(t.title)}`;
/** Fallback when album or album artist differ between the tags and Jellyfin (e.g. compilations). */
export const looseKeyOf = (t: SongTags) => `${norm((t.artist || t.albumArtist || '').split(/[,;&/]| feat\.? /i)[0])}|${norm(t.title)}`;

// ---- Storage ----

export function saveSounds(rows: SoundRow[]) {
  const stmt = db.prepare(
    `INSERT INTO song_sound (key, loose_key, path, json, updated_at) VALUES (?, ?, ?, ?, datetime('now'))
     ON CONFLICT(path) DO UPDATE SET key = excluded.key, loose_key = excluded.loose_key, json = excluded.json, updated_at = excluded.updated_at`,
  );
  db.exec('BEGIN');
  try {
    for (const r of rows) stmt.run(keyOf(r), looseKeyOf(r), r.path, JSON.stringify(r));
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  index = undefined; // rebuilt on next use
}

export const soundCount = () => (db.prepare('SELECT COUNT(*) AS n FROM song_sound').get() as { n: number }).n;

// ---- The comparable "sound" of a song ----

/** Tempo folded into one octave (70-140 BPM), so a half- or double-time reading of the same beat matches. */
function foldedTempo(bpm: number): number {
  if (!bpm || !Number.isFinite(bpm)) return 0;
  let b = bpm;
  while (b >= 140) b /= 2;
  while (b < 70) b *= 2;
  return Math.log2(b / 70); // 0..1
}

// Each measurement and how much it counts. Timbre (12 MFCCs) together counts about as much as energy.
const FEATURES: { get: (r: SoundRow) => number; weight: number }[] = [
  { get: (r) => foldedTempo(r.bpm), weight: 0.6 },
  { get: (r) => Math.min(Math.max(r.danceability, 0), 3), weight: 0.8 },
  { get: (r) => r.loudness, weight: 1 },
  { get: (r) => r.dynamicComplexity, weight: 0.6 },
  { get: (r) => r.onsetRate, weight: 1 },
  { get: (r) => Math.log(Math.max(r.brightness, 1)), weight: 1.2 },
  { get: (r) => r.noisiness, weight: 1 },
  { get: (r) => r.zcr, weight: 0.6 },
  ...Array.from({ length: 12 }, (_, i) => ({ get: (r: SoundRow) => r.mfcc?.[i] ?? 0, weight: 0.3 })),
];

interface Index {
  byKey: Map<string, Float64Array>;
  byLoose: Map<string, Float64Array>;
  /** Mood rank 0 (calmest) .. 1 (liveliest) among all analysed songs, for the DJ's Chill / Upbeat. */
  moodByKey: Map<string, number>;
  moodByLoose: Map<string, number>;
}

/**
 * How lively a song is, from tempo (not folded: 160 BPM is livelier than 80), loudness, how busy it is
 * (onsets) and energy. Each is scaled to the library's spread before adding, like the sound vectors.
 */
const LIVELY: ((r: SoundRow) => number)[] = [
  (r) => Math.min(Math.max(r.bpm || 0, 50), 220),
  (r) => r.loudness,
  (r) => r.onsetRate,
  (r) => r.energy ?? 0,
];
let index: Index | undefined;

/** Every analysed song as a vector, each measurement scaled to the library's spread (z-scores × weight). */
function getIndex(): Index {
  if (index) return index;
  const rows = (db.prepare('SELECT key, loose_key, json FROM song_sound').all() as { key: string; loose_key: string; json: string }[]).map((r) => {
    const row = JSON.parse(r.json) as SoundRow;
    return { key: r.key, loose: r.loose_key, raw: FEATURES.map((f) => f.get(row)), lively: LIVELY.map((f) => f(row)) };
  });
  const mean = FEATURES.map((_, i) => rows.reduce((n, r) => n + r.raw[i], 0) / Math.max(rows.length, 1));
  const sd = FEATURES.map((_, i) => Math.sqrt(rows.reduce((n, r) => n + (r.raw[i] - mean[i]) ** 2, 0) / Math.max(rows.length, 1)) || 1);
  const byKey = new Map<string, Float64Array>();
  const byLoose = new Map<string, Float64Array>();
  for (const r of rows) {
    const v = Float64Array.from(r.raw.map((x, i) => ((x - mean[i]) / sd[i]) * FEATURES[i].weight));
    byKey.set(r.key, v);
    if (!byLoose.has(r.loose)) byLoose.set(r.loose, v);
  }
  // Mood: liveliness as z-scores summed, then each song's rank among all analysed songs (0..1).
  const lm = LIVELY.map((_, i) => rows.reduce((n, r) => n + r.lively[i], 0) / Math.max(rows.length, 1));
  const ls = LIVELY.map((_, i) => Math.sqrt(rows.reduce((n, r) => n + (r.lively[i] - lm[i]) ** 2, 0) / Math.max(rows.length, 1)) || 1);
  const lively = rows.map((r) => ({ r, v: r.lively.reduce((n, x, i) => n + (x - lm[i]) / ls[i], 0) })).sort((a, b) => a.v - b.v);
  const moodByKey = new Map<string, number>();
  const moodByLoose = new Map<string, number>();
  lively.forEach(({ r }, i) => {
    const rank = lively.length > 1 ? i / (lively.length - 1) : 0.5;
    moodByKey.set(r.key, rank);
    if (!moodByLoose.has(r.loose)) moodByLoose.set(r.loose, rank);
  });
  index = { byKey, byLoose, moodByKey, moodByLoose };
  return index;
}

export function soundOf(t: SongTags): Float64Array | undefined {
  const idx = getIndex();
  return idx.byKey.get(keyOf(t)) ?? idx.byLoose.get(looseKeyOf(t));
}

/** How lively a song is compared with every analysed song: 0 calmest .. 1 liveliest; undefined if not measured. */
export function moodRankOf(t: SongTags): number | undefined {
  const idx = getIndex();
  return idx.moodByKey.get(keyOf(t)) ?? idx.moodByLoose.get(looseKeyOf(t));
}

export function distance(a: Float64Array, b: Float64Array): number {
  let n = 0;
  for (let i = 0; i < a.length; i++) n += (a[i] - b[i]) ** 2;
  return Math.sqrt(n);
}

// ---- Ordering ----

export interface Orderable {
  artist: string; // main artist (used to keep the same artist apart)
  sound?: Float64Array;
}

function shuffled<T>(list: T[], rand: () => number): T[] {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * Orders songs so each sounds like the one before, without becoming predictable:
 * - starts at a random song (or `first`)
 * - each next song comes from the few closest-sounding of a random handful still left, so the
 *   order drifts smoothly but differs every time
 * - never the same artist as the last 2 songs when there's another choice
 * Songs that weren't analysed borrow the sound of another song by the same artist, if any; otherwise
 * they're placed where they fit least badly (they count as "average"). With too few analysed songs
 * (under half), returns null so callers keep their usual shuffle.
 */
export function smoothOrder<T extends Orderable>(items: T[], opts: { rand?: () => number; first?: T } = {}): T[] | null {
  const rand = opts.rand ?? Math.random;
  if (items.length < 3) return null;
  const known = items.filter((t) => t.sound).length;
  if (known < items.length / 2) return null;

  // Unanalysed songs: use the artist's average sound, else the overall average (all zeros = library mean).
  const byArtist = new Map<string, Float64Array[]>();
  for (const t of items) if (t.sound) byArtist.set(t.artist, [...(byArtist.get(t.artist) ?? []), t.sound]);
  const dims = items.find((t) => t.sound)!.sound!.length;
  const soundOfItem = new Map<T, Float64Array>();
  for (const t of items) {
    if (t.sound) soundOfItem.set(t, t.sound);
    else {
      const same = byArtist.get(t.artist);
      const avg = new Float64Array(dims);
      if (same) for (const v of same) for (let i = 0; i < dims; i++) avg[i] += v[i] / same.length;
      soundOfItem.set(t, avg);
    }
  }

  const left = shuffled(items, rand);
  const out: T[] = [];
  const take = (t: T) => {
    left.splice(left.indexOf(t), 1);
    out.push(t);
  };
  take(opts.first && left.includes(opts.first) ? opts.first : left[0]);
  const SAMPLE = 12; // look at this many random candidates...
  const CLOSEST = 3; // ...and pick one of the closest few
  while (left.length) {
    let pool: T[] = [];
    // Keep the last 2 artists out when possible (no "A, B, A"), then fewer.
    for (const gap of [2, 1, 0]) {
      const avoid = new Set(out.slice(out.length - gap).map((t) => t.artist));
      if (gap === 0) avoid.clear();
      pool = left.filter((t) => !avoid.has(t.artist));
      if (pool.length) break;
    }
    // An artist with lots of songs left must get going, or they'd end up back to back at the end:
    // when one artist has at least a third of what's left, choose among their songs.
    const counts = new Map<string, number>();
    for (const t of left) counts.set(t.artist, (counts.get(t.artist) ?? 0) + 1);
    const [busiest, most] = [...counts].sort((a, b) => b[1] - a[1])[0];
    if (most * 3 > left.length + 2 && pool.some((t) => t.artist === busiest)) pool = pool.filter((t) => t.artist === busiest);
    const last = soundOfItem.get(out[out.length - 1])!;
    const sample = pool.slice(0, SAMPLE); // `left` is shuffled, so this is a random handful
    const scored = sample.map((t) => ({ t, d: distance(last, soundOfItem.get(t)!) })).sort((a, b) => a.d - b.d);
    // One of the closest few, but only ones nearly as close as the best match (so a far-off song
    // isn't picked just because the handful had few close ones).
    const near = scored.slice(0, CLOSEST).filter((x) => x.d <= scored[0].d * 1.5 + 0.5);
    take(near[Math.floor(rand() * near.length)].t);
  }
  return out;
}
