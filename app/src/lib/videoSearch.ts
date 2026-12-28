// Finding movies and shows by title in the list the app already holds (the TV's Search). Pure, so it's
// unit tested (test/videoSearch.test.mjs).
import type { VideoItem } from './jellyfin';

/** Lower case, no accents or punctuation: "Amélie" matches "amelie", "WALL·E" matches "wall e". */
const plain = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/**
 * Titles matching what was typed, best first: every typed word must start a word of the title (or of its
 * original title). Titles that start with the whole query come first, then A to Z.
 */
export function searchVideos<T extends Pick<VideoItem, 'Name' | 'OriginalTitle'>>(items: T[], query: string): T[] {
  const q = plain(query);
  if (!q) return [];
  const words = q.split(' ');
  const hits: { item: T; rank: number }[] = [];
  for (const item of items) {
    const names = [item.Name, item.OriginalTitle].filter((n): n is string => Boolean(n)).map(plain);
    let rank = -1;
    for (const name of names) {
      const parts = name.split(' ');
      if (!words.every((w) => parts.some((p) => p.startsWith(w)))) continue;
      const r = name === q ? 0 : name.startsWith(q) ? 1 : 2;
      rank = rank < 0 ? r : Math.min(rank, r);
    }
    if (rank >= 0) hits.push({ item, rank });
  }
  return hits.sort((a, b) => a.rank - b.rank || a.item.Name.localeCompare(b.item.Name)).map((h) => h.item);
}
