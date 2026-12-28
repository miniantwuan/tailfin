// What the screens do with video downloads (DESIGN.md §2 "Video downloads"): whether to offer Download,
// starting one (with the Alerts for why it couldn't start), and the taps on an item that's already
// downloading or downloaded. The engine itself is behind lib/videoDownloads.ts.
import { useQuery } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { AccessibilityInfo, Alert } from 'react-native';
import { create } from 'zustand';
import { formatBytes } from './downloads';
import { canDownload, video, type VideoItem } from './jellyfin';
import { useVideoDownloads, videoDownloads, type StartResult, type VideoDownload } from './videoDownloads';

/** Items whose download is being planned and started (the tap waits for this): shows a spinner. */
export const useStartingVideoDownloads = create<{ ids: Record<string, true> }>(() => ({ ids: {} }));
const setStarting = (ids: string[], on: boolean) =>
  useStartingVideoDownloads.setState((s) => {
    const next = { ...s.ids };
    for (const id of ids) {
      if (on) next[id] = true;
      else delete next[id];
    }
    return { ids: next };
  });
export const useStartingVideoDownload = (id: string | undefined) => useStartingVideoDownloads((s) => Boolean(id && s.ids[id]));

export type DownloadCheck = { ok: boolean; reason?: 'format' | 'notFile'; sizeBytes: number };

/**
 * Whether each item can be saved to this phone (the account allows downloads and the file plays here as
 * it is), from jellyfin downloadCheck. Nothing is offered while it loads, offline, or when the check fails.
 */
export function useVideoDownloadChecks(itemIds: string[]): { allowed: boolean; checks: Record<string, DownloadCheck>; pending: boolean } {
  // Same query as useCanDownload (lib/downloads.ts), read here for its pending state too.
  const policy = useQuery({ queryKey: ['canDownload'], queryFn: canDownload, staleTime: Infinity });
  const allowed = policy.data === true;
  const ids = [...itemIds].sort();
  const q = useQuery({
    queryKey: ['videoDownloadCheck', ...ids],
    queryFn: async () => {
      const rows = await video.downloadCheck(ids);
      const out: Record<string, DownloadCheck> = {};
      for (const r of rows) out[r.itemId] = { ok: r.ok, reason: r.reason, sizeBytes: r.sizeBytes };
      return out;
    },
    enabled: allowed && ids.length > 0,
    staleTime: 10 * 60_000,
    retry: 1,
  });
  // Still finding out whether Download can show (so its slot can hold a spinner instead of re-spacing).
  const pending = policy.isPending || (allowed && ids.length > 0 && q.isPending);
  return { allowed, checks: allowed ? q.data ?? {} : {}, pending };
}

/** "42%" (whole percent, never 100% before it's done). */
export function downloadPercent(d: VideoDownload): number {
  if (d.state === 'done') return 100;
  const total = d.bytesTotal || d.sizeBytes;
  if (!total) return 0;
  return Math.min(99, Math.floor((d.bytesDownloaded / total) * 100));
}

/** "1.1 of 2.3 GB" (both in the total's unit). */
export function downloadedOfTotal(d: VideoDownload): string {
  const total = d.bytesTotal || d.sizeBytes;
  const done = Math.min(d.bytesDownloaded, total || d.bytesDownloaded);
  if (total >= 1e9) return `${(done / 1e9).toFixed(1)} of ${(total / 1e9).toFixed(1)} GB`;
  if (total >= 1e6) return `${Math.round(done / 1e6)} of ${Math.round(total / 1e6)} MB`;
  return `${formatBytes(done)} of ${formatBytes(total)}`;
}

/** What a not-yet-finished download is doing, in words: "42% · 1.1 of 2.3 GB", "Preparing for this phone", "Waiting for Wi-Fi", "Paused", "Couldn't finish". */
export function downloadStatusText(d: VideoDownload): string {
  switch (d.state) {
    case 'preparing':
      return 'Preparing for this phone';
    case 'waiting-wifi':
      return 'Waiting for Wi-Fi';
    case 'paused':
      return 'Paused';
    case 'failed':
      return "Couldn't finish";
    case 'done':
      return formatBytes(d.bytesTotal || d.bytesDownloaded || d.sizeBytes);
    default:
      return `${downloadPercent(d)}% · ${downloadedOfTotal(d)}`;
  }
}

/** For screen readers, on rows and buttons: "Downloaded", "Downloading, 42%", "Waiting for Wi-Fi, 42%". */
export function downloadA11yState(d: VideoDownload | undefined): string | undefined {
  if (!d) return undefined;
  const pct = `${downloadPercent(d)}%`;
  switch (d.state) {
    case 'done':
      return 'Downloaded';
    case 'preparing':
      return 'Preparing download';
    case 'waiting-wifi':
      return 'Waiting for Wi-Fi';
    case 'paused':
      return `Download paused, ${pct}`;
    case 'failed':
      return "Download couldn't finish";
    default:
      return `Downloading, ${pct}`;
  }
}

export const isUnfinished = (d: VideoDownload | undefined) => Boolean(d && d.state !== 'done');

/** Shows the Alert for a download that didn't start. */
export function startFailedAlert(r: StartResult) {
  if (r.ok) return;
  switch (r.reason) {
    case 'no-space':
      return Alert.alert('Not enough space', `This needs ${formatBytes(r.neededBytes)}. Your phone has ${formatBytes(r.freeBytes)} free.`);
    case 'not-allowed':
      return Alert.alert("Downloads are off for your account", 'Ask the person who runs your Jellyfin server to allow downloads.');
    case 'cant-save':
      return Alert.alert("Can't download this", "This file can't be saved to this phone.");
    default:
      return Alert.alert("Couldn't start the download", 'Check your connection and try again.');
  }
}

/**
 * Starts downloading one item or several (a season: one space check for all). Shows the spinner while
 * it plans, then a success haptic and announcement, or the Alert saying why not. Never throws.
 */
export async function startVideoDownloads(itemIds: string[], name?: string): Promise<boolean> {
  if (!itemIds.length) return false;
  setStarting(itemIds, true);
  let r: StartResult;
  try {
    r = itemIds.length === 1 ? await videoDownloads.start(itemIds[0]) : await videoDownloads.startMany(itemIds);
  } catch {
    r = { ok: false, reason: 'failed' };
  } finally {
    setStarting(itemIds, false);
  }
  if (!r.ok) {
    startFailedAlert(r);
    return false;
  }
  Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
  AccessibilityInfo.announceForAccessibility(
    itemIds.length === 1 ? `Downloading ${name ?? 'this video'}` : `Downloading ${itemIds.length} episodes`,
  );
  return true;
}

/** Runs an engine call; a failure gets a plain Alert (and never throws to the caller). */
async function quietly(p: () => Promise<void>) {
  try {
    await p();
  } catch {
    Alert.alert("Couldn't change the download", 'Try again in a moment.');
  }
}

export const pauseVideoDownload = (id: string) => quietly(() => videoDownloads.pause(id));
export const resumeVideoDownload = (id: string) => quietly(() => videoDownloads.resume(id));
export const cancelVideoDownload = (id: string) => quietly(() => videoDownloads.cancel(id));
export const removeVideoDownload = (id: string) => quietly(() => videoDownloads.remove(id));

/**
 * Tapping a download that isn't finished: Pause (or Resume / Try again), Cancel download, Keep.
 * Three buttons at most (Android drops the rest, DESIGN.md §3).
 */
export function downloadingAlert(d: VideoDownload, name: string) {
  const id = d.itemId;
  const running = d.state === 'downloading' || d.state === 'queued' || d.state === 'waiting-wifi' || d.state === 'preparing';
  Alert.alert(name, downloadStatusText(d), [
    running
      ? { text: 'Pause', onPress: () => pauseVideoDownload(id) }
      : { text: d.state === 'failed' ? 'Try again' : 'Resume', onPress: () => resumeVideoDownload(id) },
    { text: 'Cancel download', style: 'destructive', onPress: () => cancelVideoDownload(id) },
    { text: 'Keep', style: 'cancel' },
  ]);
}

/** The name a download's Alerts and announcements use: "Severance · S2 · E3", or the movie's title. */
export function nameOf(item: VideoItem): string {
  if (item.Type !== 'Episode') return item.Name;
  const code = item.ParentIndexNumber != null && item.IndexNumber != null ? `S${item.ParentIndexNumber} · E${item.IndexNumber}` : undefined;
  return [item.SeriesName, code].filter(Boolean).join(' · ') || item.Name;
}

/** Removing a video always asks first (it costs gigabytes to get back), naming it. */
export function confirmRemoveVideoDownload(item: VideoItem) {
  Alert.alert(`Remove the download of ${nameOf(item)}?`, "It stays on your server; it'll stream again when you play it.", [
    { text: 'Cancel', style: 'cancel' },
    {
      text: 'Remove',
      style: 'destructive',
      onPress: async () => {
        await removeVideoDownload(item.Id);
        AccessibilityInfo.announceForAccessibility('Download removed');
      },
    },
  ]);
}

/** A show's row in Library › Downloads: "Remove 3 episodes of Static Bloom?". */
export function confirmRemoveShowDownloads(showName: string, itemIds: string[]) {
  const n = itemIds.length;
  Alert.alert(`Remove ${n} ${n === 1 ? 'episode' : 'episodes'} of ${showName}?`, "They stay on your server; they'll stream again when you play them.", [
    { text: 'Cancel', style: 'cancel' },
    {
      text: 'Remove',
      style: 'destructive',
      onPress: async () => {
        for (const id of itemIds) await removeVideoDownload(id);
        AccessibilityInfo.announceForAccessibility('Downloads removed');
      },
    },
  ]);
}

/** "Download season": names the count and size first ("Download 8 episodes? About 9.6 GB."). */
export function confirmDownloadEpisodes(ids: string[], bytes: number) {
  const n = ids.length;
  Alert.alert(`Download ${n} ${n === 1 ? 'episode' : 'episodes'}?`, bytes > 0 ? `About ${formatBytes(bytes)}.` : undefined, [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Download', onPress: () => startVideoDownloads(ids) },
  ]);
}

export function confirmRemoveAllVideoDownloads() {
  Alert.alert('Remove all video downloads?', "Your movies and shows stay on your server; they'll stream again when you play them.", [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Remove all', style: 'destructive', onPress: () => quietly(() => videoDownloads.removeAll()) },
  ]);
}

/** Whether any finished video download is on the phone (for "Go to Downloads"). */
export const useHasVideoDownloads = () => useVideoDownloads((s) => Object.values(s.downloads).some((d) => d.state === 'done'));
