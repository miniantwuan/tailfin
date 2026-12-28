// What the open video offers and has chosen, shared between the player and the Subtitles & audio sheet
// (a separate native sheet route, so it reads this store and calls back into the player).
import { create } from 'zustand';
import type { SubtitleTrack, VideoTrack } from './jellyfin';

interface VideoTracksState {
  audio: VideoTrack[];
  subtitles: SubtitleTrack[];
  audioIndex?: number;
  /** -1 = subtitles off. */
  subtitleIndex?: number;
  /** Set by the player while a video is open. */
  choose: ((kind: 'audio' | 'subtitle', index: number) => void) | null;
}

export const useVideoTracks = create<VideoTracksState>(() => ({ audio: [], subtitles: [], choose: null }));

/** Whether there's anything to choose (more than one audio track, or any subtitles). */
export const hasTrackChoices = (s: Pick<VideoTracksState, 'audio' | 'subtitles'>) => s.audio.length > 1 || s.subtitles.length > 0;
