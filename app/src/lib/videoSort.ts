// Sorting and filtering a list of movies and shows on "See all" screens (the phone's category screen and
// the TV's grid), kept in one place so the two can't drift.
import { dailyShuffle } from './categories';
import type { VideoItem } from './jellyfin';

export type VideoListSort = 'name' | 'added' | 'year' | 'random';
export const VIDEO_LIST_SORTS: { key: VideoListSort; label: string }[] = [
  { key: 'name', label: 'A–Z' },
  { key: 'added', label: 'Recently added' },
  { key: 'year', label: 'Year' },
  { key: 'random', label: 'Random' },
];

export type VideoKind = 'all' | 'movies' | 'shows';
export const VIDEO_KINDS: { key: VideoKind; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'movies', label: 'Movies' },
  { key: 'shows', label: 'Shows' },
];

// A show counts as added when its newest episode arrived.
const added = (i: VideoItem) => i.DateLastMediaAdded ?? i.DateCreated ?? '';
const compare: Record<Exclude<VideoListSort, 'random'>, (a: VideoItem, b: VideoItem) => number> = {
  name: (a, b) => a.Name.localeCompare(b.Name),
  added: (a, b) => added(b).localeCompare(added(a)),
  year: (a, b) => (b.ProductionYear ?? 0) - (a.ProductionYear ?? 0),
};

export const isKind = (i: VideoItem, kind: VideoKind) => kind === 'all' || (kind === 'movies' ? i.Type === 'Movie' : i.Type === 'Series');

/** A sorted copy. Random is a fresh order each day, the same all day (`seed` keeps lists apart). */
export function sortVideos(items: VideoItem[], sort: VideoListSort, seed: string): VideoItem[] {
  return sort === 'random' ? dailyShuffle(items, seed) : [...items].sort(compare[sort]);
}
