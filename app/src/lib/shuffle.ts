// Shuffling that feels random to people: no plain Fisher-Yates straight to the queue.
import { isLiveAlbum, isLiveTitle } from './live';

export function shuffled<T>(list: T[]): T[] {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const INTERLUDE_TITLE = /\b(interlude|intro|outro|skit|prelude|segue|reprise)\b/i;

/**
 * Short in-between tracks (interludes, intros, outros, skits) that belong inside their album but not
 * in radio or a library-wide shuffle: under a minute, or with such a title and under 2.5 minutes (so a
 * real song called "Intro" still plays). Same rule as the server's mixes (server/src/mixes.ts).
 */
/** Interludes and live recordings: they play inside their album, not in radio or Shuffle all. */
export const notForMixes = (t: { name: string; duration: number; album?: string }) => isInterlude(t) || isLiveTitle(t.name) || isLiveAlbum(t.album);

export function isInterlude(t: { name: string; duration: number }): boolean {
  if (!t.duration) return false;
  return t.duration < 60 || (t.duration < 150 && INTERLUDE_TITLE.test(t.name));
}

const mainArtist = (t: { artist: string }) => t.artist.split(', ')[0].toLowerCase();

/**
 * A shuffle that feels like one: songs this phone played in the last 12 hours go last, and each
 * artist's songs are spread out evenly instead of clumping (a "balanced shuffle": every artist's songs
 * are spaced across the list at a random offset, with a little jitter, then the list is read in order).
 */
export function freshShuffle<T extends { id: string; artist: string }>(list: T[], heardRecently: (id: string) => boolean): T[] {
  const fresh = balanced(list.filter((t) => !heardRecently(t.id)));
  const heard = balanced(list.filter((t) => heardRecently(t.id)));
  // Where the two parts meet, avoid the same artist twice in a row if a swap fixes it.
  if (fresh.length && heard.length && mainArtist(fresh[fresh.length - 1]) === mainArtist(heard[0])) {
    const i = heard.findIndex((t) => mainArtist(t) !== mainArtist(heard[0]) && (heard.length < 2 || mainArtist(t) !== mainArtist(heard[1])));
    if (i > 0) [heard[0], heard[i]] = [heard[i], heard[0]];
  }
  return [...fresh, ...heard];
}

function balanced<T extends { artist: string }>(list: T[]): T[] {
  const byArtist = new Map<string, T[]>();
  for (const t of shuffled(list)) byArtist.set(mainArtist(t), [...(byArtist.get(mainArtist(t)) ?? []), t]);
  const placed: { at: number; t: T }[] = [];
  for (const songs of byArtist.values()) {
    const n = songs.length;
    const offset = Math.random() / n;
    songs.forEach((t, i) => placed.push({ at: offset + i / n + ((Math.random() - 0.5) * 0.2) / n, t }));
  }
  const out = placed.sort((a, b) => a.at - b.at).map((p) => p.t);
  // Any two neighbours by the same artist left over: swap in the nearest later song that fixes it.
  for (let i = 1; i < out.length; i++) {
    if (mainArtist(out[i]) !== mainArtist(out[i - 1])) continue;
    const j = out.findIndex(
      (t, k) => k > i && mainArtist(t) !== mainArtist(out[i - 1]) && (k + 1 >= out.length || mainArtist(out[i]) !== mainArtist(out[k + 1])) && mainArtist(out[i]) !== mainArtist(out[k - 1]),
    );
    if (j > i) [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
