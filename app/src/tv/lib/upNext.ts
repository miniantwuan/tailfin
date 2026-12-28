// One "Continue watching" row for the TV (DESIGN.md §9; owner, 2026-12-25): what you stopped in the middle
// of and each show's next episode together, most recently watched first, one tile per show. The phone
// uses the same rule (lib/useUpNext).
// Pure (type imports only), so `npm test` can run it.
import type { VideoItem } from '../../lib/jellyfin.ts';

export const LAST_WATCHED_KEY = ['video', 'lastWatched'] as const;
/** Jellyfin ticks per second. */
const TICKS = 10_000_000;

const time = (iso?: string) => (iso ? Date.parse(iso) || 0 : 0);
const show = (i: VideoItem) => i.SeriesId ?? i.Id;

/**
 * `resume` (Jellyfin's Resume list) and `next` (Next up, already without hidden shows), by when each was
 * last watched. A half-watched item carries its own date; a next episode takes its show's newest date in
 * `watched`. A show appears once: whichever of the two was watched later. Next episodes whose show has no
 * date in `watched` keep Jellyfin's order (also newest first) after everything dated.
 */
export function mergeUpNext(resume: VideoItem[], next: VideoItem[], watched: VideoItem[] = []): VideoItem[] {
  const showAt = new Map<string, number>();
  for (const e of watched) if (e.SeriesId) showAt.set(e.SeriesId, Math.max(showAt.get(e.SeriesId) ?? 0, time(e.UserData?.LastPlayedDate)));
  const rows = [
    ...resume.map((item, order) => ({ item, at: time(item.UserData?.LastPlayedDate), order })),
    ...next.map((item, order) => ({ item, at: showAt.get(show(item)) ?? 0, order: resume.length + order })),
  ].sort((a, b) => b.at - a.at || a.order - b.order);
  const seen = new Set<string>();
  return rows.filter(({ item }) => !seen.has(show(item)) && seen.add(show(item))).map((r) => r.item);
}

/** The word on the tile: is this picking up where you stopped, or a new episode? */
export function upNextNote(item: VideoItem): string {
  const at = (item.UserData?.PlaybackPositionTicks ?? 0) / TICKS;
  if (at <= 0) return item.Type === 'Episode' ? 'Next episode' : 'Play';
  const left = Math.round(((item.RunTimeTicks ?? 0) / TICKS - at) / 60);
  if (left <= 0) return 'Continue';
  // Past 99 minutes the box would run out of room on a still: "Continue · 1 h 40 min left" drops its first word.
  return left > 99 ? `${Math.floor(left / 60)} h ${left % 60} min left` : `Continue · ${left} min left`;
}
