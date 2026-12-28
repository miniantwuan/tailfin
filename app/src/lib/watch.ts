// Small helpers the Watch screens share: labels, resume points, and opening the player.
import { router } from 'expo-router';
import type { VideoItem } from './jellyfin';

const TICKS = 10_000_000;

export const ticksToSeconds = (ticks?: number | null) => (ticks ? ticks / TICKS : 0);

/** "1h 56m", "42m". */
export function runtime(ticks?: number | null): string | undefined {
  const mins = Math.round(ticksToSeconds(ticks) / 60);
  if (!mins) return undefined;
  const h = Math.floor(mins / 60);
  return h ? `${h}h ${mins % 60}m` : `${mins}m`;
}

/** "1:02:30" / "4:05", for "Resume 1:02:30". */
export function clock(seconds: number): string {
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** Where to resume, in seconds (0 = start). */
export const resumeSeconds = (item: VideoItem) => ticksToSeconds(item.UserData?.PlaybackPositionTicks);

/** 0–1 for the progress bar, or undefined when not started. */
export function progress(item: VideoItem): number | undefined {
  const pct = item.UserData?.PlayedPercentage;
  if (pct && pct > 0 && !item.UserData?.Played) return Math.min(pct / 100, 1);
  const pos = resumeSeconds(item);
  const total = ticksToSeconds(item.RunTimeTicks);
  return pos > 0 && total > 0 ? Math.min(pos / total, 1) : undefined;
}

/** "S2 · E3". */
export const episodeCode = (e: VideoItem) =>
  e.ParentIndexNumber != null && e.IndexNumber != null ? `S${e.ParentIndexNumber} · E${e.IndexNumber}` : undefined;

/** "2016 · 1h 56m · PG-13 · ★ 7.9" */
export function metaLine(item: VideoItem): string {
  return [
    item.ProductionYear,
    item.Type === 'Series' ? undefined : runtime(item.RunTimeTicks),
    item.OfficialRating,
    item.CommunityRating ? `★ ${item.CommunityRating.toFixed(1)}` : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
}

export function openVideo(item: Pick<VideoItem, 'Id' | 'Type' | 'SeriesId'>) {
  if (item.Type === 'Movie') router.push(`/watch/movie/${item.Id}`);
  else if (item.Type === 'Series') router.push(`/watch/show/${item.Id}`);
  else if (item.Type === 'Episode' && item.SeriesId) router.push(`/watch/show/${item.SeriesId}`);
}

/** Opens the player. `fromStart` ignores the resume point. */
export function playVideo(item: VideoItem, opts: { fromStart?: boolean } = {}) {
  const start = opts.fromStart ? 0 : Math.floor(resumeSeconds(item));
  router.push({ pathname: '/watch-player', params: { id: item.Id, start: String(start) } });
}

/** The movie or show page for a request result that Jellyfin has (Seerr gives its Jellyfin id). */
export function watchPath(r: { mediaType: 'movie' | 'tv'; jellyfinId?: string; availability: string }): string | undefined {
  if (!r.jellyfinId || (r.availability !== 'available' && r.availability !== 'partial')) return undefined;
  return r.mediaType === 'movie' ? `/watch/movie/${r.jellyfinId}` : `/watch/show/${r.jellyfinId}`;
}

/**
 * Where a request row goes: Ready titles open their page to watch; everything else (including a show
 * that's only partly there, so missing seasons can still be requested) opens the request details.
 */
export function openRequestResult(r: { mediaType: 'movie' | 'tv'; tmdbId: number; jellyfinId?: string; availability: string }) {
  const path = r.availability === 'available' ? watchPath(r) : undefined;
  router.push((path ?? `/video/${r.mediaType}/${r.tmdbId}`) as never);
}
