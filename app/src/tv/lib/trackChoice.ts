// Choosing subtitles and audio on a movie or show page, before playing (owner, DECISIONS.md 2026-12-01
// "What the TV app must be"). The choice is saved exactly where the player saves it (trackPrefs, per
// show or movie, by language and kind), so useVideoPlayback applies it before anything loads and the
// phone's rule "remembered for the show" holds on the TV too.
//
// The tracks come from PlaybackInfo with the TV's own profile (the same call the player makes), so the
// list, the names and the "re-encodes the video" notes match what will actually play. Nothing streams
// until the player opens the URL.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { pickTracks, tvPlaybackTarget, video, type SubtitleTrack, type VideoPlayback, type VideoTrack } from '../../lib/jellyfin';
import { getTrackPref, setTrackPref, type TrackPref } from '../../lib/trackPrefs';
import { audioLabel, subtitleLabel } from './trackLabels';
import { useTvSettings } from './tvSettings';

export interface TrackChoice {
  /** Undefined while loading or when it failed. */
  playback: VideoPlayback | undefined;
  loading: boolean;
  failed: boolean;
  /** The tracks that will play: the saved choice, else Jellyfin's pick. Subtitle -1 = off. */
  audioIndex?: number;
  subtitleIndex?: number;
  /** Anything to choose (more than one audio track, or any subtitles). */
  hasChoices: boolean;
  choose(kind: 'audio' | 'subtitle', index: number): Promise<void>;
}

/** `itemId`: the movie, or the episode Play would start; `prefKey`: the movie's id or the show's id. */
export function useTrackChoice(itemId: string | undefined, prefKey: string | undefined): TrackChoice {
  const qc = useQueryClient();
  const passthrough = useTvSettings((s) => s.passthrough);
  const info = useQuery({
    // Not under ['video'] (a Watch refresh must not refetch it), and per passthrough setting.
    queryKey: ['tv-tracks', itemId, passthrough],
    queryFn: () => {
      const target = tvPlaybackTarget({ passthrough });
      return video.playbackInfo(itemId!, { profile: target.profile, directAudioCodecs: target.directAudioCodecs });
    },
    enabled: Boolean(itemId),
    staleTime: 5 * 60_000,
    retry: 1,
  });
  const pref = useQuery({ queryKey: ['tv-track-pref', prefKey], queryFn: async () => (await getTrackPref(prefKey!)) ?? null, enabled: Boolean(prefKey) });
  const pb = info.data;
  const want = pb && pref.data ? pickTracks(pb, pref.data) : {};
  const audioIndex = want.audioStreamIndex ?? pb?.audioStreamIndex;
  const subtitleIndex = want.subtitleStreamIndex ?? pb?.subtitleStreamIndex ?? -1;

  const choose = async (kind: 'audio' | 'subtitle', index: number) => {
    if (!pb || !prefKey) return;
    const next = trackPrefFor(pb, audioIndex, subtitleIndex, kind, index);
    await setTrackPref(prefKey, next);
    await qc.invalidateQueries({ queryKey: ['tv-track-pref', prefKey] });
  };

  return {
    playback: pb,
    loading: info.isLoading || pref.isLoading,
    failed: info.isError,
    audioIndex,
    subtitleIndex,
    hasChoices: !!pb && (pb.audioTracks.length > 1 || pb.subtitleTracks.length > 0),
    choose,
  };
}

/**
 * The preference to save after choosing `index` of `kind`, keeping the other kind as it is: the same
 * shape the player saves (useVideoPlayback chooseTrack › remember), by language and kind.
 */
export function trackPrefFor(
  tracks: { audioTracks: VideoTrack[]; subtitleTracks: SubtitleTrack[] },
  audioIndex: number | undefined,
  subtitleIndex: number | undefined,
  kind: 'audio' | 'subtitle',
  index: number,
): TrackPref {
  const audio = tracks.audioTracks.find((t) => t.index === (kind === 'audio' ? index : audioIndex));
  const sub = tracks.subtitleTracks.find((t) => t.index === (kind === 'subtitle' ? index : subtitleIndex));
  const subOff = kind === 'subtitle' ? index < 0 : subtitleIndex === undefined || subtitleIndex < 0;
  return { audioLanguage: audio?.language, subtitleLanguage: subOff ? 'off' : sub?.language, subtitleKind: subOff ? undefined : sub?.kind };
}

/** Saves "subtitles off" for the show or movie (the player's "Play without subtitles"). */
export function saveSubtitlesOff(prefKey: string) {
  return setTrackPref(prefKey, { subtitleLanguage: 'off', subtitleKind: undefined });
}

/** "Japanese · 5.1 audio · English subtitles" / "Subtitles off", for the page's note under the buttons. */
export function trackSummary(c: TrackChoice): string | undefined {
  const pb = c.playback;
  if (!pb || !c.hasChoices) return undefined;
  const parts: string[] = [];
  if (pb.audioTracks.length > 1) {
    const i = pb.audioTracks.findIndex((t) => t.index === c.audioIndex);
    if (i >= 0) parts.push(`${audioLabel(pb.audioTracks[i], i)} audio`);
  }
  if (pb.subtitleTracks.length) {
    const sub = pb.subtitleTracks.find((t) => t.index === c.subtitleIndex);
    parts.push(sub ? `${subtitleLabel(sub)} subtitles` : 'Subtitles off');
  }
  return parts.join(' · ') || undefined;
}
