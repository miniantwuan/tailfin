// Video downloads (DESIGN.md §2 "Video downloads"; DECISIONS.md 2026-11-29): the full-quality file of a
// movie or episode saved on this phone, with the chosen subtitles as .vtt files, its artwork, segments and
// track list, so it plays (and Next episode / Skip intro work) with no connection.
//
// This file is the contract the screens and the player use. The engine behind it (queueing, the native
// background downloader, the index on disk, offline-play records and their sync) lives in
// videoDownloadEngine.native.ts for phones and videoDownloadEngine.ts for the web preview.
import { create } from 'zustand';
import type { DownloadSubtitle, MediaSegment, OfflinePlay, SubtitleTrack, VideoItem, VideoTrack } from './jellyfin';

/** 'preparing': the server is repackaging the file for this phone (remux) before it downloads (DESIGN.md "Preparing"). */
export type VideoDownloadState = 'queued' | 'preparing' | 'waiting-wifi' | 'downloading' | 'paused' | 'done' | 'failed';

export interface SavedSubtitle extends Omit<DownloadSubtitle, 'url'> {
  /** file:// URI of the saved .vtt */
  localUri: string;
}

export interface VideoDownload {
  itemId: string;
  mediaSourceId: string;
  state: VideoDownloadState;
  bytesDownloaded: number;
  /** Total from the server once known (Content-Length), else the plan's size. */
  bytesTotal: number;
  /** Jellyfin's size for the file when the download was planned (for checkDownloads). */
  sizeBytes: number;
  /** file:// URI of the video once done. */
  localUri?: string;
  container: string;
  durationSeconds: number;
  subtitles: SavedSubtitle[];
  audioTracks: VideoTrack[];
  embeddedSubtitles: SubtitleTrack[];
  segments: MediaSegment[];
  /** file:// URIs of saved artwork. */
  images: { poster?: string; still?: string; backdrop?: string };
  item: VideoItem;
  /** ms since 1970 */
  addedAt: number;
  /** Set when the server no longer has this file (removed or replaced): shown, playable, never auto-deleted. */
  serverState?: 'removed' | 'changed';
}

export interface VideoDownloadsState {
  /** By item id. */
  downloads: Record<string, VideoDownload>;
  /** Settings › "Download videos over mobile data" (off by default). */
  allowMobileData: boolean;
}

export const useVideoDownloads = create<VideoDownloadsState>(() => ({ downloads: {}, allowMobileData: false }));

/** Why a download didn't start, for the Alert the screen shows. */
export type StartResult =
  | { ok: true }
  | { ok: false; reason: 'no-space'; neededBytes: number; freeBytes: number }
  | { ok: false; reason: 'not-allowed' | 'cant-save' | 'offline' | 'failed' };

export interface VideoDownloadEngine {
  /** Load the index from disk, re-attach running native downloads, mark the downloads folder excluded from backup, then sync pending offline plays. Called once at app start. */
  init(): Promise<void>;
  /** Plans (jellyfin downloadPlan), checks space (size + 1 GB), saves subtitles and artwork, then starts the video file. */
  start(itemId: string): Promise<StartResult>;
  /**
   * Several episodes at once (Download season). Each starts as soon as its own plan is in, while the running
   * total (plus 1 GB) fits; returns ok when at least one started, else the first reason (no-space with the
   * total). On Android, episodes not started because the app went to the background are left 'paused'
   * (Resume starts them).
   */
  startMany(itemIds: string[]): Promise<StartResult>;
  pause(itemId: string): Promise<void>;
  resume(itemId: string): Promise<void>;
  /** Stops a running download and deletes what was saved. */
  cancel(itemId: string): Promise<void>;
  /** Deletes a finished download (files and index entry). */
  remove(itemId: string): Promise<void>;
  removeAll(): Promise<void>;
  setAllowMobileData(allow: boolean): Promise<void>;
  /** The player records where an offline (or downloaded) viewing stopped; synced to Jellyfin when online. */
  recordOfflinePlay(p: { itemId: string; positionSeconds: number; finished: boolean; heardAt?: number }): Promise<void>;
  /** Drops the item's pending offline play (the player calls it when a later live Stopped report reached Jellyfin). */
  clearOfflinePlay(itemId: string): Promise<void>;
  /** The item open in the player (null when it closes): syncPending leaves its pending play alone meanwhile. */
  setPlayingItem(itemId: string | null): Promise<void>;
  /**
   * Optional (added for the player): the newest viewing of this item recorded with recordOfflinePlay that
   * hasn't been sent to Jellyfin yet, or undefined. The player resumes from it instead of the server's
   * (older) resume point.
   */
  pendingOfflinePlay?(itemId: string): Promise<OfflinePlay | undefined>;
  /** Send pending offline plays now (also runs at init and when the connection comes back). */
  syncPending(): Promise<void>;
  /** Free space on the phone in bytes (best effort). */
  freeSpace(): Promise<number>;
}

// The platform engine registers itself here (videoDownloadEngine.native.ts / videoDownloadEngine.ts).
let engine: VideoDownloadEngine | null = null;
export function registerVideoDownloadEngine(e: VideoDownloadEngine) {
  engine = e;
}
function need(): VideoDownloadEngine {
  if (!engine) throw new Error('Video download engine not registered');
  return engine;
}

export const videoDownloads: VideoDownloadEngine = {
  init: () => need().init(),
  start: (id) => need().start(id),
  startMany: (ids) => need().startMany(ids),
  pause: (id) => need().pause(id),
  resume: (id) => need().resume(id),
  cancel: (id) => need().cancel(id),
  remove: (id) => need().remove(id),
  removeAll: () => need().removeAll(),
  setAllowMobileData: (a) => need().setAllowMobileData(a),
  recordOfflinePlay: (p) => need().recordOfflinePlay(p),
  clearOfflinePlay: (id) => need().clearOfflinePlay(id),
  setPlayingItem: (id) => need().setPlayingItem(id),
  syncPending: () => need().syncPending(),
  freeSpace: () => need().freeSpace(),
};

/** See VideoDownloadEngine.pendingOfflinePlay; undefined when the engine doesn't keep them or can't tell. */
export function pendingOfflinePlay(itemId: string): Promise<OfflinePlay | undefined> {
  return Promise.resolve()
    .then(() => engine?.pendingOfflinePlay?.(itemId))
    .catch(() => undefined);
}

/** The finished download for an item, if any (what the player plays from the phone). */
export function downloadedVideo(itemId: string): VideoDownload | undefined {
  const d = useVideoDownloads.getState().downloads[itemId];
  return d && d.state === 'done' && d.localUri ? d : undefined;
}

/** One item's download, reactive (undefined when none). */
export function useVideoDownload(itemId: string | undefined): VideoDownload | undefined {
  return useVideoDownloads((s) => (itemId ? s.downloads[itemId] : undefined));
}
