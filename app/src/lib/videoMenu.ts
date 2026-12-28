// Actions for a movie, show or episode, shared by the press-and-hold menu (components/VideoMenu.tsx)
// and the tile's screen-reader actions.
import type { useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { router } from 'expo-router';
import { AccessibilityInfo, Alert } from 'react-native';
import { create } from 'zustand';
import type { IconName } from '../components/ui';
import { video, type VideoItem } from './jellyfin';
import { openVideo, resumeSeconds } from './watch';
import { twuanflix, twuanflixConfigured } from './twuanflix';
import { cancelVideoDownload, confirmRemoveShowDownloads, confirmRemoveVideoDownload, nameOf, startVideoDownloads } from './videoDownloadActions';
import { useVideoDownloads } from './videoDownloads';

/**
 * Where the menu was opened: a Next up tile adds "Hide next episode"; an episode row on its own
 * show page leaves out "Go to show".
 */
export type VideoMenuContext = 'nextUp' | 'showPage' | 'downloadedShow' | undefined;

export const useVideoMenu = create<{ item: VideoItem | null; context: VideoMenuContext }>(() => ({ item: null, context: undefined }));

export function openVideoMenu(item: VideoItem, context?: VideoMenuContext) {
  Haptics.selectionAsync().catch(() => undefined);
  useVideoMenu.setState({ item, context });
  router.push('/video-menu');
}

export const NEXT_UP_HIDDEN_KEY = ['twuanflix', 'nextUpHidden'];
type Hidden = { hidden: { seriesId: string; episodeId: string; hiddenAt: string }[] };

/** Next up without the shows this person removed (until a newer episode shows for that show). */
export function withoutHidden(items: VideoItem[], hidden?: Hidden): VideoItem[] {
  if (!hidden?.hidden.length) return items;
  const gone = new Set(hidden.hidden.map((h) => `${h.seriesId}:${h.episodeId}`));
  const key = (id?: string) => (id ?? '').replace(/-/g, '').toLowerCase();
  return items.filter((i) => !gone.has(`${key(i.SeriesId)}:${key(i.Id)}`));
}

export interface VideoAction {
  /** Set on the actions a page picks out by name (the TV's movie and show pages). */
  id?: 'watched' | 'removeResume' | 'removeNextUp';
  icon: IconName;
  label: string;
  run: () => unknown;
  /** Shows the change on every screen at once; returns how to undo it if Jellyfin refuses. */
  optimistic?: () => () => void;
  /** Queries to refresh from Jellyfin afterwards. */
  refresh?: () => void;
  /** Said to screen readers when it's done. */
  done?: string;
  failTitle?: string;
}

type QC = ReturnType<typeof useQueryClient>;

/**
 * Applies `fn` to every cached copy of a video item under ['video'] (lists, grids, pages, single items).
 * `fn` returns the new item, or null to drop it from lists. Returns an undo.
 */
function patchCached(qc: QC, id: string, fn: (i: VideoItem) => VideoItem | null): () => void {
  const snapshot = qc.getQueriesData({ queryKey: ['video'] });
  const patch = (v: unknown): unknown => {
    if (Array.isArray(v)) {
      return v.flatMap((x) => {
        if (x && typeof x === 'object' && (x as VideoItem).Id === id) {
          const next = fn(x as VideoItem);
          return next ? [next] : [];
        }
        return [patch(x)];
      });
    }
    if (!v || typeof v !== 'object') return v;
    const o = v as Record<string, unknown>;
    if (o.Id === id) return fn(o as unknown as VideoItem) ?? o;
    if (Array.isArray(o.Items)) return { ...o, Items: patch(o.Items) };
    if (Array.isArray(o.pages)) return { ...o, pages: patch(o.pages) };
    return v;
  };
  qc.setQueriesData({ queryKey: ['video'] }, (old: unknown) => patch(old));
  return () => snapshot.forEach(([key, data]) => qc.setQueryData(key, data));
}

/**
 * The menu's actions for an item; the tile's screen-reader actions use the same list. `downloadable`:
 * this item may be saved to the phone (account setting and file checked), so "Download" is offered;
 * "Remove download" / "Cancel download" show whenever there is one.
 */
export function videoActions(
  item: VideoItem,
  qc: QC,
  context?: VideoMenuContext,
  /** `open`: how "Go to movie / show" opens the page (the TV has its own routes). */
  opts: { downloadable?: boolean; open?: (item: VideoItem) => void } = {},
): VideoAction[] {
  const open = opts.open ?? openVideo;
  const watched = Boolean(item.UserData?.Played);
  const isEpisode = item.Type === 'Episode';
  // Not awaited: the screen already shows the change.
  const refresh = () => {
    for (const key of [['video', 'resume'], ['video', 'nextUp'], ['video', 'item', item.Id], ['video', 'episodes']]) {
      qc.invalidateQueries({ queryKey: key });
    }
  };
  const download = useVideoDownloads.getState().downloads[item.Id];
  const canSave = item.Type === 'Movie' || item.Type === 'Episode';
  // A show's row in Library › Downloads: remove its downloaded episodes (asks first; the count matches the row's).
  const showEpisodeIds =
    context === 'downloadedShow'
      ? Object.values(useVideoDownloads.getState().downloads)
          .filter((d) => d.item.SeriesId === item.Id && d.state === 'done')
          .map((d) => d.itemId)
      : [];
  // Runs after the menu closes; its own Alerts explain anything that goes wrong.
  const downloadActions: VideoAction[] = !canSave
    ? []
    : download?.state === 'done'
      ? [{ icon: 'close-circle-outline', label: 'Remove download', run: () => confirmRemoveVideoDownload(item) }]
      : download
        ? [{ icon: 'stop-circle-outline', label: 'Cancel download', done: 'Download cancelled', run: () => cancelVideoDownload(item.Id) }]
        : opts.downloadable
          ? [{ icon: 'arrow-down-circle-outline', label: 'Download', run: () => startVideoDownloads([item.Id], nameOf(item)) }]
          : [];
  // The saved copy of a show doesn't know its watched state, so its menu only goes to the show or removes.
  if (context === 'downloadedShow') {
    return [
      { icon: 'tv-outline', label: 'Go to show', run: () => openVideo(item) },
      ...(showEpisodeIds.length
        ? [{ icon: 'close-circle-outline' as IconName, label: 'Remove downloads', run: () => confirmRemoveShowDownloads(item.Name, showEpisodeIds) }]
        : []),
    ];
  }
  return [
    ...(context === 'showPage'
      ? []
      : [
          {
            icon: (isEpisode || item.Type === 'Series' ? 'tv-outline' : 'film-outline') as IconName,
            label: isEpisode || item.Type === 'Series' ? 'Go to show' : 'Go to movie',
            run: () => open(item),
          },
        ]),
    {
      id: 'watched',
      icon: watched ? 'eye-off-outline' : 'checkmark-circle-outline',
      label: watched ? 'Mark unwatched' : 'Mark watched',
      done: watched ? 'Marked unwatched' : 'Marked watched',
      failTitle: "Couldn't change that",
      // Either way Jellyfin clears the resume point, so it leaves Continue watching too.
      optimistic: () =>
        patchCached(qc, item.Id, (i) => ({
          ...i,
          UserData: { ...i.UserData, Played: !watched, PlaybackPositionTicks: 0, PlayedPercentage: undefined },
        })),
      run: () => video.setPlayed(item.Id, !watched),
      refresh,
    },
    // Offered whenever Jellyfin has a resume point (the same test it uses for Continue watching).
    ...(resumeSeconds(item) > 0
      ? [
          {
            id: 'removeResume' as const,
            icon: 'close-circle-outline' as IconName,
            label: 'Remove from Continue watching',
            done: 'Removed from Continue watching',
            failTitle: "Couldn't remove it",
            optimistic: () => {
              const undoResume = patchCachedIn(qc, ['video', 'resume'], item.Id);
              const undoPos = patchCached(qc, item.Id, (i) => ({ ...i, UserData: { ...i.UserData, PlaybackPositionTicks: 0, PlayedPercentage: undefined } }));
              return () => {
                undoPos();
                undoResume();
              };
            },
            run: () => video.removeFromResume(item.Id),
            refresh,
          },
        ]
      : []),
    // Kept on the Twuanflix server (Jellyfin can't): only when there is one.
    ...(context === 'nextUp' && item.SeriesId && twuanflixConfigured()
      ? [
          {
            id: 'removeNextUp' as const,
            icon: 'remove-circle-outline' as IconName,
            label: 'Hide next episode',
            done: 'Next episode hidden',
            failTitle: "Couldn't hide it",
            optimistic: () => {
              const before = qc.getQueryData<Hidden>(NEXT_UP_HIDDEN_KEY);
              const entry = { seriesId: item.SeriesId!.replace(/-/g, '').toLowerCase(), episodeId: item.Id.replace(/-/g, '').toLowerCase(), hiddenAt: new Date().toISOString() };
              qc.setQueryData<Hidden>(NEXT_UP_HIDDEN_KEY, { hidden: [...(before?.hidden ?? []).filter((h) => h.seriesId !== entry.seriesId), entry] });
              return () => qc.setQueryData(NEXT_UP_HIDDEN_KEY, before);
            },
            run: () => twuanflix.hideFromNextUp(item.SeriesId!, item.Id),
            refresh: () => qc.invalidateQueries({ queryKey: NEXT_UP_HIDDEN_KEY }),
          },
        ]
      : []),
    ...downloadActions,
  ];
}

/** Drops an item from the lists under one key (e.g. Continue watching). Returns an undo. */
function patchCachedIn(qc: QC, key: unknown[], id: string): () => void {
  const snapshot = qc.getQueriesData({ queryKey: key });
  qc.setQueriesData({ queryKey: key }, (old: unknown) => (Array.isArray(old) ? old.filter((x) => (x as VideoItem)?.Id !== id) : old));
  return () => snapshot.forEach(([k, data]) => qc.setQueryData(k, data));
}

/**
 * Runs an action: the change shows at once (with a success haptic and announcement), then Jellyfin
 * is asked; if it refuses, the change is undone and a plain-language Alert explains.
 */
export async function runVideoAction(a: VideoAction) {
  const undo = a.optimistic?.();
  if (a.done) {
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
    AccessibilityInfo.announceForAccessibility(a.done);
  }
  try {
    await a.run();
    a.refresh?.();
  } catch {
    undo?.();
    Alert.alert(a.failTitle ?? "Couldn't do that", 'Check your connection to Jellyfin and try again.');
  }
}
