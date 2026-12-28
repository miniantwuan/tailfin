// Next episode and Skip intro rules (DESIGN.md Player › "Next episode and Skip intro"), shared by the
// phone player, the playback hook (useVideoPlayback) and later the TV player. Kept free of UI imports so
// the TV build can use it without the phone's controls (and their Cast button).
import type { MediaSegment } from './jellyfin';

/** Without a credits segment, "Next episode" shows this many seconds before the end. */
export const NO_CREDITS_LEAD = 20;

/** Where the credits start: Jellyfin's credits segment, else 20 s before the end (never for short videos). */
export function creditsStart(segments: MediaSegment[], duration: number): number {
  const credits = segments.find((s) => s.type === 'Outro' && s.start > duration / 2);
  return credits ? credits.start : duration > 60 ? duration - NO_CREDITS_LEAD : Infinity;
}

/** The intro or recap the picture is in, while "Skip intro" / "Skip recap" shows (not its last second, where the jump would do nothing). */
export function activeSkip(segments: MediaSegment[], time: number): MediaSegment | undefined {
  return segments.find((s) => (s.type === 'Intro' || s.type === 'Recap') && time >= s.start && time < s.end - 1);
}
