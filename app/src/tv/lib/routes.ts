// Opening pages and the player on the TV (the phone's lib/watch.ts openVideo/playVideo, with TV routes).
import { router } from 'expo-router';
import type { VideoItem } from '../../lib/jellyfin';
import { resumeSeconds } from '../../lib/watch';

// What the poster that was pressed already knows about a movie or show (name, year, pictures, progress).
// Its page draws from this at once and swaps in the full details when Jellyfin answers, instead of
// opening on an empty screen with a spinner (owner, 2026-12-19: a hitch on every screen change).
const known = new Map<string, VideoItem>();
export const knownVideo = (id: string) => known.get(id);

export function openTvVideo(item: Pick<VideoItem, 'Id' | 'Type' | 'SeriesId'>) {
  if ((item.Type === 'Movie' || item.Type === 'Series') && 'Name' in item) {
    if (known.size > 200) known.clear();
    known.set(item.Id, item as VideoItem);
  }
  if (item.Type === 'Movie') router.push({ pathname: '/movie/[id]', params: { id: item.Id } });
  else if (item.Type === 'Series') router.push({ pathname: '/show/[id]', params: { id: item.Id } });
  else if (item.Type === 'Episode' && item.SeriesId) router.push({ pathname: '/show/[id]', params: { id: item.SeriesId } });
}

/** Opens the player at the resume point, or from the start. */
export function playTv(item: VideoItem, opts: { fromStart?: boolean } = {}) {
  const start = opts.fromStart ? 0 : Math.floor(resumeSeconds(item));
  router.push({ pathname: '/player', params: { id: item.Id, start: String(start) } });
}
