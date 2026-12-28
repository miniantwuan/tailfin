// "Report a problem" with one song, episode or movie (DESIGN.md §2 "Report a problem"): what is being
// reported, the choices, and sending. Reports go to the Twuanflix server, where whoever runs it reads
// them on the admin pages. "Ask for a new copy" is only a suggestion on the report: nothing is
// replaced or downloaded because of it.
import { useQuery } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { router } from 'expo-router';
import { create } from 'zustand';
import { deviceDetails } from './device';
import type { VideoItem } from './jellyfin';
import { usePlayer, type Track } from './player';
import { twuanflix, twuanflixConfigured, TwuanflixError, type ProblemItem } from './twuanflix';
import { episodeCode } from './watch';

export type ProblemKey = 'wont-play' | 'bad-sound' | 'bad-picture-sound' | 'subtitles' | 'wrong-song' | 'wrong-video' | 'wrong-details' | 'other';

/** The choices for each kind of thing, in the order shown (keys match server/src/routes/problems.ts). */
export function problemChoices(type: ProblemItem['type']): { key: ProblemKey; label: string }[] {
  if (type === 'song') {
    return [
      { key: 'wont-play', label: "Won't play" },
      { key: 'bad-sound', label: 'Sounds bad or cuts off' },
      { key: 'wrong-song', label: "It's the wrong song" },
      { key: 'wrong-details', label: 'Wrong title or artwork' },
      { key: 'other', label: 'Something else' },
    ];
  }
  return [
    { key: 'wont-play', label: "Won't play" },
    { key: 'bad-picture-sound', label: 'Picture or sound is bad' },
    { key: 'subtitles', label: 'Subtitles are wrong or missing' },
    { key: 'wrong-video', label: type === 'movie' ? "It's the wrong movie" : "It's the wrong episode" },
    { key: 'wrong-details', label: 'Wrong title or artwork' },
    { key: 'other', label: 'Something else' },
  ];
}

/** "Something else" needs a few words; every other choice can go without. */
export const MIN_OTHER_NOTE = 5;
export const MAX_NOTE = 1000;

export interface Target {
  item: ProblemItem;
  /** The line under the title on the form ("Radiohead · Kid A", "Static Bloom · S2 · E3", "2019"). */
  subtitle?: string;
  /** Seconds in, when it's the song playing right now. */
  position?: number;
}

export const useProblemTarget = create<{ target: Target | null }>(() => ({ target: null }));

/** Whether this server takes problem reports (older Twuanflix servers, and Jellyfin alone, don't). */
export function useCanReportProblem(): boolean {
  const on = twuanflixConfigured();
  const me = useQuery({ queryKey: ['twuanflix', 'me'], queryFn: twuanflix.me, enabled: on, staleTime: 5 * 60_000 });
  return on && me.data?.features.problemReports === true;
}

function open(target: Target) {
  Haptics.selectionAsync().catch(() => undefined);
  useProblemTarget.setState({ target });
  router.push('/report-problem');
}

export function reportSongProblem(t: Track) {
  const { queue, index, position } = usePlayer.getState();
  const playingNow = queue[index]?.id === t.id;
  open({
    item: { type: 'song', id: t.id, title: t.name, by: t.artist || undefined, detail: t.album, parentId: t.albumId },
    subtitle: [t.artist, t.album].filter(Boolean).join(' · ') || undefined,
    ...(playingNow && position > 0 ? { position } : {}),
  });
}

/** Movies and episodes only (a whole show isn't one file). */
export const canReportVideo = (v: VideoItem) => v.Type === 'Movie' || v.Type === 'Episode';

/** What a report on this movie or episode is about. */
export function videoTarget(v: VideoItem): Target {
  if (v.Type === 'Episode') {
    const code = episodeCode(v) || undefined;
    return {
      item: { type: 'episode', id: v.Id, title: v.Name, by: v.SeriesName, detail: code, parentId: v.SeriesId },
      subtitle: [v.SeriesName, code].filter(Boolean).join(' · ') || undefined,
    };
  }
  const year = v.ProductionYear ? String(v.ProductionYear) : undefined;
  return { item: { type: 'movie', id: v.Id, title: v.Name, detail: year }, subtitle: year };
}

export function reportVideoProblem(v: VideoItem) {
  open(videoTarget(v));
}

export type SendError = 'offline' | 'tooMany';

/** Null when sent; 'tooMany' for 429, 'offline' for anything else. */
export async function sendProblem(target: Target, problem: ProblemKey, note: string, redownload: boolean): Promise<SendError | null> {
  try {
    await twuanflix.reportProblem({
      item: target.item,
      problem,
      ...(note.trim() ? { note: note.trim() } : {}),
      redownload,
      ...(target.position !== undefined ? { position: target.position } : {}),
      device: deviceDetails(),
    });
    return null;
  } catch (e) {
    return e instanceof TwuanflixError && e.status === 429 ? 'tooMany' : 'offline';
  }
}
