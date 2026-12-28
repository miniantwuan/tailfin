// The slice of Google Cast the video player and music casting (musicCast.ts) use. cast.native.ts wraps
// react-native-google-cast with it; cast.ts (the web preview) stands in with a pretend TV so the casting
// screens can be checked there.
import type { CastPlayback } from './jellyfin';

/** The custom message channel between the phone and our own receiver page (also in server/src/routes/cast.ts). */
export const CAST_NAMESPACE = 'urn:x-cast:app.tailfin';

export type CastPlayerState = 'idle' | 'loading' | 'buffering' | 'playing' | 'paused';
export type CastFailSignal = 'load-rejected' | 'receiver-error' | 'receiver-idle' | 'media-dropped' | 'media-replaced' | 'session-ended' | 'no-answer';
export type CastIdleReason = 'cancelled' | 'error' | 'finished' | 'interrupted';

export interface CastStatus {
  playerState: CastPlayerState | null;
  /** Only meaningful while idle. */
  idleReason?: CastIdleReason | null;
  /** The playSessionId we loaded (customData), to tell our media from someone else's. */
  playSessionId?: string;
  /** The current media's customData as we loaded it (music: CastQueueItem.customData). */
  customData?: Record<string, unknown>;
  /** The receiver's id for the current queue item. */
  currentItemId?: number;
  /** The queue as the receiver last reported it (it may list only part of a long queue). */
  queueItems?: { itemId: number; customData?: Record<string, unknown> }[];
  repeatMode?: 'off' | 'all' | 'single' | 'allAndShuffle' | null;
}

/** One song for the receiver's queue (MediaQueueItem with a MusicTrack MediaInfo). */
export interface CastQueueItem {
  url: string;
  contentType: string;
  /** Seconds. */
  duration: number;
  metadata: { type: 'musicTrack'; title: string; artist?: string; albumTitle?: string; albumArtist?: string; images: { url: string }[] };
  /** Comes back in CastStatus.customData / queueItems, to map the receiver's items to ours. */
  customData: Record<string, unknown> & { playSessionId: string };
  /** Seconds before this item is due that the receiver may start loading it. */
  preloadTime?: number;
}

export interface CastQueueLoad {
  items: CastQueueItem[];
  startIndex: number;
  /** Seconds into items[startIndex]. */
  startTime: number;
  autoplay: boolean;
  repeat: 'off' | 'single';
}

export interface CastDeviceInfo {
  /** The Cast framework's device id (matches CastDeviceEntry.id), when known. */
  id?: string;
  /** "Living Room TV": what the person named it. */
  name: string;
  /** "SHIELD Android TV", "Chromecast". Decided whether HEVC could be sent; ignored while jellyfin.ts CAST_HEVC is off. */
  model: string;
  /** Has a screen (Cast "VideoOut"). False for speakers: videos never play there. */
  video: boolean;
}

/** A Cast device on the network, for the "Play on TV" picker. */
export interface CastDeviceEntry {
  /** The framework's device id, passed to connectCast. */
  id: string;
  name: string;
  model: string;
  /** Has a screen (Cast "VideoOut"): TVs and streaming sticks. False for speakers and audio receivers. */
  video: boolean;
}

export interface CastClient {
  /**
   * Loads the stream on the TV at c.startTime and plays it, with c.activeTextTrackId switched on.
   * `onFail` is called (once) if the TV gives up on it before it ever plays or pauses: the receiver's
   * error, the media dropped (status gone or idle with nothing of ours), the session ending, or no word
   * for CAST_CONFIRM_MS. `signal` says which, for the error report.
   */
  load(c: CastPlayback, itemId: string, onFail?: (signal: CastFailSignal) => void): Promise<void>;
  play(): Promise<void>;
  pause(): Promise<void>;
  seek(seconds: number): Promise<void>;
  /** A side-loaded subtitle's id (CastTextTrack.id), or null for none. */
  setTextTrack(id: number | null): Promise<void>;
  /** Stops the video on the TV; the TV stays connected. */
  stop(): Promise<void>;
  /** Replaces what the receiver plays with a queue (loadMedia with queueData). */
  loadQueue(q: CastQueueLoad): Promise<void>;
  /** Adds items before the receiver's item `beforeItemId`, or at the end (null). */
  insertItems(items: CastQueueItem[], beforeItemId: number | null): Promise<void>;
  /** The receiver's next / previous queue item. */
  next(): Promise<void>;
  previous(): Promise<void>;
}

/**
 * What a video load tells the TV about itself (MediaInfo.customData): our playSessionId (to tell our media
 * from anyone else's) and enough to follow the video again if the app is closed and reopened while it
 * plays there (CastBridge -> videoCast.adoptResumed). No URLs, no token.
 */
export interface CastVideoData {
  kind: 'video';
  itemId: string;
  playSessionId: string;
  mediaSourceId: string;
  playMethod: 'DirectPlay' | 'Transcode';
  /** CastPlayback.streamOffset, seconds. */
  offset: number;
  /** The item's length, seconds. */
  duration: number;
  seekByReload: boolean;
  audio?: number;
  sub?: number;
  /** "Severance" / "S2 · E3 · Hello"; a movie: its name. */
  title: string;
  subtitle?: string;
  /** Poster, on the TV's address (images need no sign-in). */
  art?: string;
  /** The phone was paused when it cast this: the TV app starts it paused (the receiver page gets autoplay false). */
  paused?: boolean;
  [key: string]: unknown;
}

export function castVideoData(c: CastPlayback, itemId: string): CastVideoData {
  const m = c.metadata;
  const episode = m.type === 'tvShow';
  const code = episode && m.seasonNumber !== undefined && m.episodeNumber !== undefined ? `S${m.seasonNumber} · E${m.episodeNumber}` : undefined;
  return {
    kind: 'video',
    itemId,
    playSessionId: c.playSessionId,
    mediaSourceId: c.mediaSourceId,
    playMethod: c.playMethod,
    offset: c.streamOffset,
    duration: c.duration,
    seekByReload: c.seekByReload,
    audio: c.audioStreamIndex,
    sub: c.subtitleStreamIndex,
    title: episode ? (m.seriesTitle ?? m.title) : m.title,
    subtitle: episode ? [code, m.title].filter(Boolean).join(' · ') || undefined : undefined,
    art: m.images[0]?.url,
    ...(c.startPaused ? { paused: true } : {}),
  };
}

/** The video customData from a status, if it is one of ours (castVideoData). */
export function asCastVideoData(d: Record<string, unknown> | undefined): CastVideoData | null {
  return d && d.kind === 'video' && typeof d.itemId === 'string' && typeof d.playSessionId === 'string' && typeof d.mediaSourceId === 'string' ? (d as CastVideoData) : null;
}
