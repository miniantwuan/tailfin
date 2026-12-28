// Playing one movie or episode: everything except drawing it. Shared by the phone's player
// (app/watch-player.tsx) and the TV app's player, so their Jellyfin rules can't drift apart.
//
// - PlaybackInfo for this device (the phone's profile, or `target` for the TV), with the show's remembered
//   audio and subtitles applied before anything loads.
// - Reporting to Jellyfin: start, progress every 10 s (paused or not; it keeps a transcode alive), stopped.
//   Leaving at any point resumes there next time (on any Jellyfin app).
// - Subtitles & audio: switch in the player when it can, else reload at the same moment (useVideoTracks
//   is the sheet's store).
// - Next episode and Skip intro (DESIGN.md Player › "Next episode and Skip intro"): finished = moving on or
//   past the credits start, saved at the full length.
// - Downloads (DESIGN.md "Video downloads" › Playing): played from the file with or without a connection;
//   saved .vtt subtitles are drawn by the screen (overlaySub); a viewing Jellyfin didn't hear about is kept
//   on the phone and sent later.
// - Casting (optional, `casting`; the phone passes phoneCasting): the video moves to a TV at the same moment
//   and back again; progress keeps being reported from the TV. Closing while casting leaves the video on the
//   TV (videoCast.ts). A load the TV never confirms (CAST_CONFIRM_MS) or drops counts as failed: Alert, the
//   Cast session ends, the phone carries on. Without `casting` (the TV app) none of this runs.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { router } from 'expo-router';
import { useVideoPlayer, type VideoPlayer } from 'expo-video';
import { useEffect, useMemo, useRef, useState } from 'react';
import { AccessibilityInfo, Alert, AppState } from 'react-native';
import { CAST_CONFIRM_MS, tvClock, withTimeout } from './castFeed';
import { movesOnAfterCast, TV_WORD_WAIT_MS, tvDroppedLoad, tvNowFor, tvStatusFor, tvWordFor } from './castRules';
import type { CastClient, CastDeviceInfo, CastStatus } from './castTypes';
import {
  CAST_HEVC,
  castPlaybackInfo,
  JellyfinError,
  PlaybackError,
  matchNativeTrack,
  pickTracks,
  serverPlayIsNewer,
  switchPlan,
  switchTracks,
  video,
  type CastPlayback,
  type MediaSegment,
  type PlaybackTarget,
  type SubtitleTrack,
  type VideoItem,
  type VideoPlayback,
} from './jellyfin';
import { player as music } from './player';
import { useSession } from './session';
import { getTrackPref, setTrackPref } from './trackPrefs';
import { twuanflix } from './twuanflix';
import type { TvVideo } from './videoCast';
import { downloadedVideo, pendingOfflinePlay, useVideoDownloads, videoDownloads, type VideoDownload } from './videoDownloads';
import { creditsStart } from './videoSegments';
import { useVideoTracks } from './videoTracks';
import { resumeSeconds } from './watch';

const REPORT_EVERY_MS = 10_000;

/** Play state the controls draw from while the video is on a TV (VideoControls' Transport). */
export interface RemoteTransport {
  playing: boolean;
  loading: boolean;
  time: number;
  duration: number;
  play(): void;
  pause(): void;
  seek(seconds: number): void;
}

/** What a video left on the TV looks like when this player takes it back (videoCast.take). */
export type TakenVideo = { video: TvVideo; position: number; paused: boolean };

/**
 * Casting, injected so the TV app can play with no Cast module at all. The hooks are called on every
 * render in this order, so one object must be used for the player's whole life.
 */
export interface VideoCasting {
  useDevice(): CastDeviceInfo | null;
  useClient(): CastClient | null;
  useStatus(): CastStatus | null;
  /** The TV's position as last reported (castFeed). */
  usePosition(): number | null;
  /** Ends the Cast session (the picker shows "This phone" again). */
  end(): Promise<void>;
  /** The session wasn't started for video, so the TV shows the receiver page, not the TV app (cast.native). */
  needsVideoSession?(): boolean;
  /** Connects to the same TV again, asked for video; the new session's client then takes the video. */
  recastForVideo?(): Promise<boolean>;
  /** Reopened from the mini player: the video still on the TV, or null. */
  take(itemId: string): TakenVideo | null;
  /** Whether the TV app said it moved on from this play session to the next episode by itself. */
  tvMovedOn?(playSessionId: string): boolean;
  /** The TV app's own messages ("video.next", "video.end"); returns the unsubscribe. */
  onTvMessage?(listener: (message: Record<string, unknown>) => void): () => void;
  /** Asks the TV app what it plays now ("video.state?"; it answers "video.now" through onTvMessage). */
  askTv?(): void;
  /** Files a note about a cast that ended in a way worth looking at (the app's error reports). */
  note?(what: string, detail: string): void;
  /** The player closes while the video plays on the TV: from here on videoCast.ts follows it. */
  handOver(item: VideoItem | undefined, v: Omit<TvVideo, 'title' | 'subtitle' | 'art'>, fallbackArt: string | undefined, position: number, paused: boolean): void;
}

/** No casting (the TV app). */
const noCasting: VideoCasting = {
  useDevice: () => null,
  useClient: () => null,
  useStatus: () => null,
  usePosition: () => null,
  end: () => Promise.resolve(),
  take: () => null,
  handOver: () => undefined,
};

export interface VideoPlaybackOptions {
  id: string;
  /** Where to start (the resume point), seconds. */
  startSeconds: number;
  /** Reopened from the mini player while the video plays on the TV (phone only). */
  fromTv?: boolean;
  /** Another player than this phone's (the TV app: tvPlaybackTarget). Default: the phone's profile. */
  target?: PlaybackTarget;
  /** Google Cast (the phone: phoneCasting). Default: none. */
  casting?: VideoCasting;
  /** The video ended (and isn't moving on): default router.back(). */
  onExit?: () => void;
  /** Move on to the next episode: default replaces the phone's /watch-player with it. */
  onPlayNext?: (next: VideoItem, startSeconds: number) => void;
  /** Load at `startSeconds` and wait there, paused, until played (the TV app: a video cast from a paused phone). */
  startPaused?: boolean;
  /**
   * Set to give this player a playback session (PlaybackInfo) of its own, never one a player just before
   * it asked for. The TV app passes the cast's play session: a cast that replaced the TV's own player for
   * the same episode at the same moment was handed that player's session, which the old player ended as it
   * closed; the cast then "finished" at once, the phone gave up and the TV went on to the episode after
   * (owner's Shield, 2026-12-27).
   */
  playbackKey?: string;
}

export interface VideoPlaybackState {
  player: VideoPlayer;
  /** The movie or episode (offline: the download's copy). */
  item: VideoItem | undefined;
  /** Played from this download, or undefined. */
  download: VideoDownload | undefined;
  /** Still finding out how to play it (show a spinner). */
  waiting: boolean;
  /** Couldn't play it (show "Couldn't play this" with Try again). */
  failed: boolean;
  /**
   * Why it failed (null while it plays), so a screen can offer the right way out (play without subtitles,
   * other tracks, try again). Codes and codec names only: never a URL, token or server message.
   */
  error: PlaybackFailure | null;
  /**
   * How the stream now playing reaches the player (on the TV while casting), as reported to Jellyfin.
   * 'Transcode' includes a remux with the video copied (Jellyfin serves no HTTP "direct stream" for
   * video; see transcodeReasons for why). Null before PlaybackInfo has answered.
   */
  playMethod: VideoPlayback['playMethod'] | null;
  /** Jellyfin's TranscodeReasons for this device's stream (e.g. AudioCodecNotSupported, SubtitleCodecNotSupported); undefined while casting. */
  transcodeReasons: string[] | undefined;
  retrying: boolean;
  retry(): void;
  /** Why the player is waiting (the spinner's spoken label), or null. */
  switching: string | null;
  /** The saved .vtt to draw over the picture (downloads, on this device only), or null. */
  overlaySub: string | null;
  /** On a TV: the casting view instead of the picture. */
  casting: { deviceName: string; stopping: boolean; stop(): void } | null;
  /** On a TV: its play state for the controls (undefined: use the player's own). */
  remote: RemoteTransport | undefined;
  /** The current stream's length (before the player knows it), seconds. */
  streamDuration: number;
  isEpisode: boolean;
  segments: MediaSegment[];
  nextUp: VideoItem | null | undefined;
  /** The person's Jellyfin "Play next episode automatically". */
  autoplay: boolean;
  playNext(): void;
  /** Jump to a moment (Skip intro), on the TV when casting. */
  seek(seconds: number): void;
}

/**
 * Why playback failed:
 * - playbackInfo: Jellyfin's PlaybackInfo refused or failed. `code` is its ErrorCode (NotAllowed,
 *   NoCompatibleStream, RateLimitExceeded) or "HTTP <status>".
 * - player: the player couldn't play the stream it was given (decoder, container, a broken file).
 * - load: the stream couldn't be opened, or a hand-back from a TV never got going.
 * - offline: no connection to the server (the request never got an answer).
 * subtitleCodec / audioCodec: the tracks chosen at the time (Jellyfin's codec names), when known.
 */
export interface PlaybackFailure {
  kind: 'playbackInfo' | 'player' | 'load' | 'offline';
  code?: string;
  subtitleCodec?: string;
  audioCodec?: string;
}

/** PlaybackInfo's error as a PlaybackFailure (no message text: it can carry server details). */
function playbackInfoFailure(e: unknown): PlaybackFailure {
  if (e instanceof PlaybackError) return { kind: 'playbackInfo', code: e.code };
  if (e instanceof JellyfinError) return { kind: 'playbackInfo', code: `HTTP ${e.status}` };
  // fetch's own failure (no connection, DNS, refused): React Native and browsers throw a TypeError.
  if (e instanceof TypeError || (e instanceof Error && e.name === 'AbortError')) return { kind: 'offline' };
  return { kind: 'playbackInfo' };
}

/** A new PlaySessionId for a download played from the phone (Jellyfin takes any id for direct play). */
function newPlaySessionId() {
  let s = '';
  for (let i = 0; i < 32; i++) s += Math.floor(Math.random() * 16).toString(16);
  return s;
}

/**
 * A download as the player's VideoPlayback: the local file, played as is (DirectPlay, the download's
 * media source). Audio: only tracks inside the file that this phone decodes (there's no server to convert
 * one offline). Subtitles: the saved .vtt files (drawn by SubtitleOverlay; deliveredInStream false, so
 * matchNativeTrack leaves the player's own subtitles off) and the text tracks inside the file the player
 * shows by itself; when a track is both, the saved file wins (DESIGN: subtitles come from what was saved).
 */
/** A resume point this close to the end (or past it) plays from the beginning. */
const RESUME_END_MARGIN_SECONDS = 5;

function localPlayback(dl: VideoDownload, startSeconds: number): VideoPlayback {
  const fileDefault = dl.audioTracks.find((a) => a.isDefault) ?? dl.audioTracks[0];
  const audio = dl.audioTracks.filter((a) => a.directPlayable !== false || a === fileDefault);
  // Without a remembered choice, the track Jellyfin picked for this person when it was downloaded
  // (isSelected = PlaybackInfo's DefaultAudioStreamIndex: their preferred language and "Play default audio
  // track regardless of language"), as online; the file's default when the phone can't switch to it.
  const start = audio.find((a) => a.isSelected && a.directPlayable !== false) ?? fileDefault;
  const inFile = new Map(dl.embeddedSubtitles.map((t) => [t.index, t]));
  const saved: SubtitleTrack[] = dl.subtitles.map((st) => {
    const twin = inFile.get(st.index);
    return {
      index: st.index,
      label: st.label,
      title: twin?.title,
      language: st.language ?? twin?.language,
      codec: 'webvtt',
      isDefault: twin?.isDefault ?? false,
      isSelected: false,
      isForced: st.kind === 'signs' || !!twin?.isForced,
      isHearingImpaired: st.kind === 'sdh',
      isExternal: true,
      kind: st.kind,
      deliveryMethod: 'External',
      deliveredInStream: false,
      needsBurnIn: false,
    };
  });
  const savedIndexes = new Set(saved.map((t) => t.index));
  const native = dl.embeddedSubtitles.filter((t) => t.deliveredInStream && !t.needsBurnIn && !savedIndexes.has(t.index));
  const subtitles = [...saved, ...native].sort((a, b) => a.index - b.index);
  const subtitle = subtitles.find((t) => t.isDefault)?.index ?? -1;
  return {
    url: dl.localUri ?? '',
    isHls: false,
    playSessionId: newPlaySessionId(),
    mediaSourceId: dl.mediaSourceId,
    playMethod: 'DirectPlay',
    audioTracks: audio.map((a) => ({ ...a, isSelected: a.index === start?.index })),
    subtitleTracks: subtitles.map((t) => ({ ...t, isSelected: t.index === subtitle })),
    audioStreamIndex: start?.index,
    subtitleStreamIndex: subtitle,
    durationSeconds: dl.durationSeconds,
    startSeconds: 0,
    requestedStartSeconds: startSeconds,
  };
}

/**
 * Where a download starts: the screen's resume point (the server's), unless a viewing on this phone that
 * Jellyfin hasn't been told about yet is newer than the server's last play (then its spot, or the start
 * if it was watched to the end).
 */
async function localStart(itemId: string, startSeconds: number, serverLastPlayed?: string): Promise<number> {
  const rec = await pendingOfflinePlay(itemId);
  // serverPlayIsNewer reads Jellyfin's 7-decimal dates (Date.parse doesn't on every engine) and allows for
  // Jellyfin closing this same viewing itself after heardAt.
  if (!rec || serverPlayIsNewer(rec, serverLastPlayed)) return startSeconds;
  return rec.finished ? 0 : Math.max(0, rec.positionSeconds);
}

/**
 * Next episode offline: only the episode straight after this one, when it's on the phone (the same
 * season's next number, else the next season's episode 1). Regular seasons only (specials have no clear
 * place), and never skipping over an episode that isn't downloaded.
 */
function nextDownloadedEpisode(downloads: Record<string, VideoDownload>, cur: VideoItem | undefined): VideoItem | null {
  if (cur?.Type !== 'Episode' || !cur.SeriesId || !cur.ParentIndexNumber || cur.IndexNumber == null) return null;
  const season = cur.ParentIndexNumber;
  const episode = cur.IndexNumber;
  const mine = Object.values(downloads)
    .filter((d) => d.state === 'done' && d.localUri && d.item.Type === 'Episode' && d.item.SeriesId === cur.SeriesId && d.item.Id !== cur.Id)
    .map((d) => d.item)
    .filter((e) => (e.ParentIndexNumber ?? 0) > 0 && e.IndexNumber != null);
  const at = (s: number, e: number) => mine.find((x) => x.ParentIndexNumber === s && x.IndexNumber === e);
  return at(season, episode + 1) ?? at(season + 1, 1) ?? null;
}

/**
 * Plays one item. Key the calling component by `id`: moving on to the next episode must start a fresh
 * player and Jellyfin session.
 */
export function useVideoPlayback(opts: VideoPlaybackOptions): VideoPlaybackState {
  const { id, startSeconds, fromTv = false, target } = opts;
  // Fixed for the player's life (its hooks run on every render, in order).
  const [casting] = useState(() => opts.casting ?? noCasting);
  const exit = useRef(opts.onExit);
  exit.current = opts.onExit;
  const goNext = useRef(opts.onPlayNext);
  goNext.current = opts.onPlayNext;
  // Set for a video that must wait paused where it starts; over the first time it plays.
  const startHeld = useRef(!!opts.startPaused);
  /** Until when a player that starts by itself after a held load is paused again (onReady). */
  const heldUntil = useRef(0);
  // Reopened from the mini player: the video still playing on the TV comes back to this screen (null if
  // it has ended meanwhile; then it starts like any other, from `start`).
  const [adopted] = useState(() => (fromTv ? casting.take(id) : null));
  const qc = useQueryClient();
  // Downloaded: played from the phone (looked at once; the player is keyed by the item).
  const [dl] = useState(() => downloadedVideo(id));
  // The owner may have set a separate address for video on the Twuanflix server (one that skips Cloudflare).
  const hasServer = Boolean(useSession((st) => st.session?.twuanflixUrl));
  const me = useQuery({ queryKey: ['twuanflix', 'me'], queryFn: twuanflix.me, enabled: hasServer, retry: 0, staleTime: 5 * 60_000 });
  const videoUrl = me.data?.videoUrl;
  const info = useQuery({
    // Not under ['video']: refreshing the Watch screens must never start a new playback session mid-film.
    queryKey: ['watch-playback', id, startSeconds, dl ? 'local' : videoUrl, ...(target ? [target.profile.Name] : []), ...(opts.playbackKey ? [opts.playbackKey] : [])],
    // The show's (or movie's) remembered audio and subtitles, applied before anything loads, so a
    // default picture subtitle never forces a burn-in we then throw away.
    queryFn: async () => {
      if (dl) {
        // No PlaybackInfo: the file, its tracks and the remembered choice are all on the phone.
        const cached = qc.getQueryData<VideoItem>(['video', 'item', id]);
        const pb = localPlayback(dl, await localStart(id, startSeconds, cached?.UserData?.LastPlayedDate));
        const pref = await getTrackPref(dl.item.SeriesId ?? id);
        if (!pref) return pb;
        const want = pickTracks(pb, pref);
        return { ...pb, audioStreamIndex: want.audioStreamIndex ?? pb.audioStreamIndex, subtitleStreamIndex: want.subtitleStreamIndex ?? pb.subtitleStreamIndex };
      }
      const pb = await video.playbackInfo(id, {
        startSeconds,
        streamBaseUrl: videoUrl,
        ...(target ? { profile: target.profile, directAudioCodecs: target.directAudioCodecs } : {}),
      });
      const it = await video.item(id).catch(() => undefined);
      const pref = await getTrackPref(it?.SeriesId ?? id);
      if (!pref) return pb;
      const want = pickTracks(pb, pref);
      const same = (want.audioStreamIndex ?? pb.audioStreamIndex) === pb.audioStreamIndex && (want.subtitleStreamIndex ?? pb.subtitleStreamIndex) === pb.subtitleStreamIndex;
      return same ? pb : switchTracks(id, pb, startSeconds, want, videoUrl, target).catch(() => pb);
    },
    // Wait for the server's answer (or its failure) so playback starts on the right address.
    // A download needs no address (nor a connection).
    enabled: !adopted && (!!dl || !hasServer || me.isFetched),
    gcTime: 0,
    staleTime: Infinity,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: 1,
  });
  // Why the player failed after PlaybackInfo answered (null: it didn't).
  const [failure, setFailure] = useState<PlaybackFailure | null>(null);
  // Title for the controls ("Severance" / "S2 · E3 · Hello"); the movie or show page usually has it cached.
  const item = useQuery({ queryKey: ['video', 'item', id], queryFn: () => video.item(id), staleTime: Infinity });
  // Offline, the download's own copy of the item.
  const itemData = item.data ?? dl?.item;
  const p = useVideoPlayer(null, (pl) => {
    pl.timeUpdateEventInterval = 0.5;
    pl.staysActiveInBackground = false;
  });
  // startHeard: Jellyfin answered our "start" (until then the timer keeps sending "start", not "progress").
  // heardAt: when Jellyfin last answered any report (ms); lastFailed: the newest report didn't get through.
  // recorded: a viewing of this download is saved on the phone (sent later), so a report that does get
  // through must clear it.
  const last = useRef({
    position: adopted?.position ?? startSeconds,
    paused: adopted?.paused ?? false,
    reportedAt: adopted ? Date.now() : 0,
    started: adopted?.video.started ?? false,
    startHeard: adopted?.video.startHeard ?? false,
    heardAt: undefined as number | undefined,
    lastFailed: false,
    recorded: false,
  });

  // Music stops while a video plays.
  useEffect(() => {
    music.pause();
  }, []);

  // Back from the TV: the phone's own stream as it was when the player closed (for coming back to the phone).
  const session = adopted?.video.phone ?? info.data;
  // The stream playing now (a track change can swap it) and the tracks chosen in it.
  const current = useRef<VideoPlayback | null>(null);
  const choice = useRef<{ audio?: number; subtitle?: number }>({});
  const pendingSeek = useRef<number | null>(null);
  /** Playback failed (shows "Couldn't play this"); records why, with the tracks chosen then. */
  const setFailed = (kind: 'player' | 'load') => {
    const pb = castRef.current ?? current.current;
    const sub = choice.current.subtitle;
    const subtitleCodec = sub === undefined || sub < 0 ? undefined : pb?.subtitleTracks.find((t) => t.index === sub)?.codec;
    const audioCodec = pb?.audioTracks.find((t) => t.index === choice.current.audio)?.codec;
    setFailure({ kind, subtitleCodec, audioCodec });
  };
  // Why the player is waiting (the spinner's spoken label), or null.
  const [switching, setSwitching] = useState<string | null>(null);
  // The saved .vtt being drawn over the picture (downloads only), or null.
  const [overlaySub, setOverlaySub] = useState<string | null>(null);

  // Casting: what the TV plays for us (null on the phone). `mode` flips to 'tv' as the handover starts,
  // so the phone's player stops reporting; `castBusy` hides TV status while a load is in flight;
  // `castSeen` is set once our stream is actually playing there (until then, idle means "not yet").
  const castDevice = casting.useDevice();
  // A speaker (no screen, e.g. still connected from music) counts as no TV at all for a video:
  // the video plays on the phone and nothing is sent there (DESIGN.md "Play on another screen").
  const anyCastClient = casting.useClient();
  const castClient = castDevice?.video ? anyCastClient : null;
  const castStatus = casting.useStatus();
  // The TV's position, from the one reader of it (castFeed.ts), moved on by castClock between its reports.
  const castPosition = casting.usePosition();
  const [castClock] = useState(() => {
    const c = tvClock();
    if (adopted) {
      c.set(adopted.position);
      c.setPlaying(!adopted.paused);
    }
    return c;
  });
  // The TV's position for this stream. Right after a load the TV can still report where the previous
  // video was (e.g. the last episode's credits), so a position counts only once it's near where we
  // started this one; until then the controls show the start time.
  const [tvTime, setTvTime] = useState<number | null>(adopted?.position ?? null);
  const tvTimeOk = useRef(!!adopted);
  const [cast, setCast] = useState<CastPlayback | null>(adopted?.video.cast ?? null);
  const castRef = useRef<CastPlayback | null>(adopted?.video.cast ?? null);
  /** A seek-reload on the TV is in progress: "Jumping there" shows until the TV plays again. */
  const jumping = useRef(false);
  const castClientRef = useRef<CastClient | null>(castClient);
  castClientRef.current = castClient;
  const castDeviceRef = useRef(castDevice);
  castDeviceRef.current = castDevice;
  const mode = useRef<'phone' | 'tv'>(adopted ? 'tv' : 'phone');
  const castBusy = useRef(false);
  const castSeen = useRef(!!adopted);
  // Bumped whenever a cast handover is decided (failed, back to the phone): a load still in flight from
  // before then must not act when it lands (it would blank the phone's stream, or put the casting view back).
  const castGen = useRef(0);
  /** When the last load went to the TV. */
  const loadSentAt = useRef(0);
  /** Connecting again for video is under way (startCasting). */
  const recasting = useRef(false);
  /** This player has had the Cast client at least once (it is null for a moment when a player opens). */
  const clientSeen = useRef(false);
  // Armed by each load on the TV until it plays there (castSeen); firing means the load failed.
  const confirmTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** A seek in a progressive transcode waiting to become a reload (reloadOnTv); the old stream's times don't count meanwhile. */
  const tvSeekTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Its title and artwork, for the mini player if the player closes while the video plays on the TV.
  const itemRef = useRef(itemData);
  itemRef.current = itemData;
  // The Shield and Google TV decode HEVC, so it can go as is; other Chromecasts get H.264.
  // A guess from the model name; if the TV then can't play an HEVC stream, `noHevc` sticks for this video.
  const noHevc = useRef(false);
  const castDone = useRef(false);

  // Next episode and Skip intro (DESIGN.md Player › "Next episode and Skip intro").
  const isEpisode = itemData?.Type === 'Episode';
  const nextEpisode = useQuery({ queryKey: ['watch-next', id], queryFn: () => video.nextEpisode(id), enabled: isEpisode, staleTime: Infinity, gcTime: 0 });
  // Offline (or when the server has none to offer), the next episode that's on the phone.
  const downloads = useVideoDownloads((st) => st.downloads);
  const localNext = useMemo(() => nextDownloadedEpisode(downloads, itemData), [downloads, itemData]);
  const nextUp = nextEpisode.data ?? localNext;
  // A download brings its own segments (Skip intro and the credits work offline).
  const segments = useQuery({ queryKey: ['watch-segments', id], queryFn: () => video.segments(id), enabled: isEpisode && !dl, staleTime: Infinity, gcTime: 0 });
  const segs = dl ? dl.segments : segments.data ?? [];
  const autoplayNext = useQuery({ queryKey: ['jellyfin', 'autoplay-next'], queryFn: () => video.autoplayNext(), staleTime: 10 * 60_000 });
  // Unknown counts as off (DESIGN): no countdown, and the end closes the player.
  const autoplay = autoplayNext.data ?? false;
  // Read when the player closes (to tell whether the credits had started).
  const isEpisodeRef = useRef(isEpisode);
  isEpisodeRef.current = isEpisode;
  const segmentsRef = useRef(segs);
  segmentsRef.current = segs;
  const handingOn = useRef(false);
  /** Moves on to the next episode: this one is saved as watched, the next starts at its resume point. */
  const playNext = () => {
    const n = nextUp;
    if (!n || handingOn.current) return;
    handingOn.current = true;
    const total = castRef.current?.duration ?? current.current?.durationSeconds;
    if (total) last.current.position = total;
    castDone.current = true;
    if (mode.current === 'phone') p.pause();
    const from = Math.floor(resumeSeconds(n));
    if (goNext.current) goNext.current(n, from);
    else router.replace({ pathname: '/watch-player', params: { id: n.Id, start: String(from) } });
  };
  const leave = () => (exit.current ? exit.current() : router.back());
  // The end of the video: the next episode if the person plays them automatically, else close.
  const atEnd = useRef(() => leave());
  atEnd.current = () => (nextUp && autoplay ? playNext() : leave());
  // Only while HEVC is sent to TVs at all (CAST_HEVC); with it off every cast is H.264 and there's no retry.
  const tvTakesHevc = () => CAST_HEVC && !noHevc.current && /shield|google tv/i.test(castDeviceRef.current?.model ?? '');
  const tvName = () => castDeviceRef.current?.name ?? 'your TV';
  const [stopping, setStopping] = useState(false);

  /** Point the player's own track selection at what's chosen (it may auto-pick subtitles otherwise). */
  const applyNative = () => {
    const pb = current.current;
    if (!pb) return;
    const sub = choice.current.subtitle;
    try {
      const subTrack = sub === undefined || sub < 0 ? undefined : pb.subtitleTracks.find((t) => t.index === sub);
      p.subtitleTrack = subTrack ? (matchNativeTrack(subTrack, p.availableSubtitleTracks, pb.subtitleTracks) ?? null) : null;
      const audTrack = pb.playMethod === 'DirectPlay' ? pb.audioTracks.find((t) => t.index === choice.current.audio) : undefined;
      const nativeAudio = audTrack ? matchNativeTrack(audTrack, p.availableAudioTracks, pb.audioTracks) : undefined;
      if (nativeAudio) p.audioTrack = nativeAudio;
    } catch {
      // Not every platform lets these be set (the web preview); the stream's defaults stay.
    }
  };

  /** The phone's stream has loaded after a (re)load: seek to where it should start and play. */
  const onReady = () => {
    const to = pendingSeek.current;
    if (to === null) return;
    // Streams always start at 0 (direct play and Jellyfin's HLS alike): seek to the resume point,
    // or to where a track change (or the TV) had got to.
    pendingSeek.current = null;
    // The player's own length can be shorter than the one Jellyfin lists (a replaced file not yet rescanned,
    // a wrong RunTimeTicks): a place past the real end would end the viewing at once, so it plays from the start.
    const pastRealEnd = p.duration > 0 && to >= p.duration - 1;
    if (pastRealEnd) last.current.position = 0;
    else if (to > 0 && p.currentTime < to - 2) p.currentTime = to;
    applyNative();
    setSwitching(null);
    if (!startHeld.current) p.play();
    else {
      // Held: it waits paused, whatever the player was doing before the video went to the TV. Some players
      // start a newly loaded stream by themselves a moment later; that is undone too (playingChange).
      heldUntil.current = Date.now() + 1500;
      p.pause();
    }
  };

  /** Share what can be chosen with the Subtitles & audio sheet. */
  const publishTracks = () => {
    // While casting, the TV's stream decides which subtitles need re-encoding.
    const pb = castRef.current ?? current.current;
    if (!pb) return;
    useVideoTracks.setState({ audio: pb.audioTracks, subtitles: pb.subtitleTracks, audioIndex: choice.current.audio, subtitleIndex: choice.current.subtitle });
    // A saved subtitle is drawn by the app, on the phone only (the TV gets the server's own track).
    const sub = choice.current.subtitle;
    setOverlaySub(dl && !castRef.current ? (dl.subtitles.find((t) => t.index === sub)?.localUri ?? null) : null);
  };

  const report = (kind: 'start' | 'progress' | 'stopped') => {
    const pb = castRef.current ?? current.current;
    if (!pb) return Promise.resolve(false);
    return video
      .reportVideo(kind, {
        itemId: id,
        playSessionId: pb.playSessionId,
        mediaSourceId: pb.mediaSourceId,
        playMethod: pb.playMethod,
        audioStreamIndex: choice.current.audio,
        subtitleStreamIndex: choice.current.subtitle,
        positionSeconds: last.current.position,
        isPaused: last.current.paused,
      })
      .then((ok) => {
        last.current.lastFailed = !ok;
        if (ok) {
          last.current.heardAt = Date.now();
          if (kind === 'start') last.current.startHeard = true;
          // Jellyfin has this viewing now: a copy saved on the phone (app sent to the background
          // offline) must not be sent again later.
          if (dl && last.current.recorded && kind !== 'start') {
            last.current.recorded = false;
            clearOffline();
          }
        }
        return ok;
      });
  };
  // The engine's new calls, guarded so a missing or failing engine never breaks playback.
  const clearOffline = () => void Promise.resolve().then(() => videoDownloads.clearOfflinePlay(id)).catch(() => undefined);
  /** Finished: moving on, or past the credits start (the same rule the close uses). Sets the position to the full length then. */
  const finishedNow = () => {
    const total = castRef.current?.duration ?? current.current?.durationSeconds ?? 0;
    const finished = handingOn.current || (isEpisodeRef.current && total > 0 && last.current.position >= creditsStart(segmentsRef.current, total));
    return { finished, total };
  };

  // A download being played: the engine knows (so it doesn't touch the file meanwhile).
  useEffect(() => {
    if (!dl) return;
    const set = (v: string | null) => void Promise.resolve().then(() => videoDownloads.setPlayingItem(v)).catch(() => undefined);
    set(id);
    return () => set(null);
  }, [dl, id]);

  useEffect(() => {
    if (!session) return;
    setFailure(null);
    current.current = session;
    // Back from the TV, the viewing carries on as it was (tracks, place, Jellyfin's session).
    choice.current = adopted ? { ...adopted.video.choice } : { audio: session.audioStreamIndex, subtitle: session.subtitleStreamIndex ?? -1 };
    publishTracks();
    // A download may resume from a newer spot saved on this phone (localStart).
    // A saved place at or past the end (the file was replaced by a shorter one, or bad data) would end the
    // viewing as soon as it loads, so it starts from the beginning instead.
    const asked = dl ? session.requestedStartSeconds : startSeconds;
    const from = adopted ? last.current.position : session.durationSeconds > 0 && asked >= session.durationSeconds - RESUME_END_MARGIN_SECONDS ? 0 : asked;
    if (!adopted) {
      last.current.position = from;
      last.current.startHeard = false;
      last.current.heardAt = undefined;
      last.current.lastFailed = false;
    }
    pendingSeek.current = !adopted && from > 0 ? from : null;
    let resumed = from === 0;
    // Progress every 10 s, paused or not: it keeps Jellyfin's transcode alive (it stops one after 60 s
    // without word) and saves the place as it plays.
    const timer = setInterval(() => {
      if (last.current.started && Date.now() - last.current.reportedAt >= REPORT_EVERY_MS - 500) {
        last.current.reportedAt = Date.now();
        // "start" again until Jellyfin has heard one (offline at the start, or it failed).
        report(last.current.startHeard ? 'progress' : 'start');
      }
    }, REPORT_EVERY_MS);
    // Killed in the background while offline, the close below never runs: save the viewing of a download
    // on the phone as the app leaves the screen, when Jellyfin hasn't been hearing us (cleared again by
    // the next report that gets through).
    const appState = AppState.addEventListener('change', (st) => {
      if (!dl || st !== 'background' || !last.current.started) return;
      if (!last.current.lastFailed && last.current.heardAt !== undefined) return;
      const { finished, total } = finishedNow();
      const positionSeconds = finished && total ? total : last.current.position;
      last.current.recorded = true;
      Promise.resolve()
        .then(() => videoDownloads.recordOfflinePlay({ itemId: id, positionSeconds, finished, heardAt: last.current.heardAt }))
        .catch(() => undefined);
    });
    const subs = [
      p.addListener('statusChange', ({ status }) => {
        if (mode.current === 'tv') return;
        if (status === 'error') setFailed('player');
        if (status === 'readyToPlay' && pendingSeek.current !== null) onReady();
        else if (status === 'readyToPlay' && !last.current.started) {
          applyNative();
          if (!startHeld.current) p.play();
        }
      }),
      p.addListener('sourceLoad', applyNative),
      p.addListener('availableSubtitleTracksChange', applyNative),
      p.addListener('availableAudioTracksChange', applyNative),
      p.addListener('playingChange', ({ isPlaying }) => {
        if (mode.current === 'tv') return;
        if (isPlaying && startHeld.current && Date.now() < heldUntil.current) return void p.pause();
        if (isPlaying) startHeld.current = false;
        last.current.paused = !isPlaying;
        if (isPlaying && !last.current.started) {
          last.current.started = true;
          last.current.reportedAt = Date.now();
          report('start');
        } else if (last.current.started) report(last.current.startHeard ? 'progress' : 'start');
      }),
      p.addListener('timeUpdate', ({ currentTime }) => {
        if (mode.current === 'tv' || handingOn.current) return;
        // Until the resume seek lands, the player can still say ~0; saving that would erase the resume point.
        if (!resumed && currentTime < from - 5) return;
        resumed = true;
        last.current.position = currentTime;
      }),
      p.addListener('playToEnd', () => mode.current === 'phone' && atEnd.current()),
      // AirPlay: keep the TV playing if the phone locks or the app goes to the background.
      p.addListener('isExternalPlaybackActiveChange', ({ isExternalPlaybackActive }) => {
        p.staysActiveInBackground = isExternalPlaybackActive;
      }),
    ];
    // Already connected to a TV: it goes straight there (the handover effect below), not to the phone.
    // (Back from the TV: it's still there; if casting has just stopped, the effect below brings it back.)
    if (!castClientRef.current && !adopted) p.replaceAsync({ uri: session.url, contentType: session.isHls ? 'hls' : 'auto' }).catch(() => setFailed('load'));
    return () => {
      clearInterval(timer);
      clearTimeout(confirmTimer.current);
      appState.remove();
      subs.forEach((x) => x.remove());
      // A load still in flight mustn't act on this closed player.
      castGen.current++;
      // Leaving the player while the video plays on the TV leaves it playing there: videoCast.ts keeps
      // following it (and reporting) and the mini player shows it. (Moving on to the next episode: that one
      // goes straight to the TV.)
      const onTv = castRef.current;
      if (onTv && !handingOn.current && !castDone.current && castSeen.current && !castBusy.current && castClientRef.current && current.current) {
        casting.handOver(
          itemRef.current,
          {
            itemId: id,
            cast: onTv,
            phone: current.current,
            choice: { ...choice.current },
            started: last.current.started,
            startHeard: last.current.startHeard,
            finishedFrom: isEpisodeRef.current && onTv.duration > 0 ? creditsStart(segmentsRef.current, onTv.duration) : Infinity,
            episode: isEpisodeRef.current,
            streamBaseUrl: videoUrl,
            hevc: tvTakesHevc(),
          },
          dl?.images.poster,
          last.current.position,
          last.current.paused,
        );
        castRef.current = null;
        mode.current = 'phone';
        last.current.started = false;
        useVideoTracks.setState({ audio: [], subtitles: [], choose: null });
        return;
      }
      // Closed while the video was still moving there: the TV stops (it stays connected for the next video).
      if (castRef.current && !handingOn.current) {
        castClientRef.current?.stop().catch(() => undefined);
        // Left before the TV got going: no "stopped" goes out below, so end its transcode here.
        if (!last.current.started && castRef.current.playMethod === 'Transcode') video.stopTranscode(castRef.current.playSessionId);
      }
      // Finished: moving on to the next episode, or leaving once the credits have started. Saved at its
      // full length, which Jellyfin counts as watched whatever its "max resume" is (and drops the resume
      // point). Marked watched directly only if that report failed: doing both would tell Trakt twice.
      // The lists refresh only after Jellyfin has saved it.
      const { finished, total } = finishedNow();
      if (finished && total) last.current.position = total;
      const position = last.current.position;
      const started = last.current.started;
      const heardAt = last.current.heardAt;
      const saved = started ? report('stopped') : Promise.resolve(false);
      castRef.current = null;
      mode.current = 'phone';
      saved
        .then(async (ok): Promise<void> => {
          if (ok) return;
          // A download watched while Jellyfin couldn't hear (offline, server down): kept on the phone and
          // sent when the connection is back (syncOfflinePlay). Only when the stop didn't get through:
          // Jellyfin sets LastPlayedDate at the start, so after a successful stop a later sync would not
          // come back 'server-newer' and the viewing would count (and scrobble) twice.
          try {
            if (dl) {
              if (started || finished) {
                await videoDownloads.recordOfflinePlay({ itemId: id, positionSeconds: position, finished, heardAt });
              }
            } else if (finished) await video.setPlayed(id, true);
          } catch {
            // Nothing more to do: the place saved earlier in the viewing stands.
          }
        })
        .finally(() => qc.invalidateQueries({ queryKey: ['video'] }));
      last.current.started = false;
      useVideoTracks.setState({ audio: [], subtitles: [], choose: null });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, p, id, startSeconds, qc]);

  /** Subtitles & audio: switch in the player when it can, else reload at the same moment. */
  const chooseTrack = async (kind: 'audio' | 'subtitle', index: number) => {
    const pb = current.current;
    if (!pb) return;
    const want = { audioStreamIndex: kind === 'audio' ? index : choice.current.audio, subtitleStreamIndex: kind === 'subtitle' ? index : choice.current.subtitle };
    const before = { ...choice.current };
    choice.current = { audio: want.audioStreamIndex, subtitle: want.subtitleStreamIndex };
    publishTracks();
    // Remembered for the show (or movie), by language and kind, once the switch has worked.
    const remember = () => {
      const audio = pb.audioTracks.find((t) => t.index === want.audioStreamIndex);
      const subtitle = pb.subtitleTracks.find((t) => t.index === want.subtitleStreamIndex);
      setTrackPref(itemData?.SeriesId ?? id, {
        audioLanguage: audio?.language,
        subtitleLanguage: want.subtitleStreamIndex === undefined || want.subtitleStreamIndex < 0 ? 'off' : subtitle?.language,
        subtitleKind: subtitle?.kind,
      }).catch(() => undefined);
    };
    if (castRef.current && castClientRef.current) return chooseOnTv(castRef.current, castClientRef.current, kind, want, before, remember);
    // Compare against the stream's own indexes as they now stand (earlier native switches included).
    const asPlaying = { ...pb, audioStreamIndex: before.audio, subtitleStreamIndex: before.subtitle };
    // A download never reloads: tracks in the file switch in the player, saved subtitles in the overlay
    // (publishTracks above), and "Off" turns both off.
    if (dl || switchPlan(asPlaying, want) === 'native') {
      applyNative();
      remember();
      return;
    }
    const position = p.currentTime;
    const why = kind === 'audio' ? 'Switching audio' : 'Switching subtitles';
    setSwitching(why);
    AccessibilityInfo.announceForAccessibility(why);
    p.pause();
    try {
      const next = await switchTracks(id, asPlaying, position, want, videoUrl, target);
      current.current = next;
      choice.current = { audio: next.audioStreamIndex ?? want.audioStreamIndex, subtitle: next.subtitleStreamIndex ?? want.subtitleStreamIndex };
      publishTracks();
      pendingSeek.current = position;
      await p.replaceAsync({ uri: next.url, contentType: next.isHls ? 'hls' : 'auto' });
      remember();
      // Keep Jellyfin's place under the new session straight away.
      last.current.reportedAt = Date.now();
      report('progress');
    } catch {
      choice.current = before;
      publishTracks();
      setSwitching(null);
      p.play();
      Alert.alert(kind === 'audio' ? "Couldn't switch audio" : "Couldn't switch subtitles", 'Try another track.');
    }
  };
  /** Subtitles & audio while casting: text subtitles switch on the TV; audio or picture subtitles reload there. */
  const chooseOnTv = async (
    c: CastPlayback,
    client: CastClient,
    kind: 'audio' | 'subtitle',
    want: { audioStreamIndex?: number; subtitleStreamIndex?: number },
    before: { audio?: number; subtitle?: number },
    remember: () => void,
  ) => {
    const side = (i?: number) => (i === undefined || i < 0 ? undefined : c.textTracks.find((t) => t.streamIndex === i));
    // A picture subtitle is burned into this stream, so even turning it off needs a new one.
    const burnedIn = c.subtitleStreamIndex !== undefined && c.subtitleStreamIndex >= 0 && !side(c.subtitleStreamIndex);
    const sub = want.subtitleStreamIndex;
    if (kind === 'subtitle' && !burnedIn && (sub === undefined || sub < 0 || side(sub))) {
      try {
        await client.setTextTrack(side(sub)?.id ?? null);
        remember();
      } catch {
        choice.current = before;
        publishTracks();
        Alert.alert("Couldn't switch subtitles", 'Try another track.');
      }
      return;
    }
    const position = last.current.position;
    castBusy.current = true;
    const gen = castGen.current;
    const why = kind === 'audio' ? 'Switching audio' : 'Switching subtitles';
    setSwitching(why);
    AccessibilityInfo.announceForAccessibility(why);
    try {
      const next = await castPlaybackInfo(id, {
        startSeconds: position,
        audioStreamIndex: want.audioStreamIndex,
        subtitleStreamIndex: want.subtitleStreamIndex,
        mediaSourceId: c.mediaSourceId,
        streamBaseUrl: videoUrl,
        hevc: tvTakesHevc(),
      });
      if (gen !== castGen.current) return;
      castSeen.current = false;
      tvTimeOk.current = false;
      setTvTime(null);
      castRef.current = next;
      setCast(next);
      await loadOnTv(client, next);
      if (gen !== castGen.current) return;
      if (c.playMethod === 'Transcode' && c.playSessionId !== next.playSessionId) video.stopTranscode(c.playSessionId);
      choice.current = { audio: next.audioStreamIndex ?? want.audioStreamIndex, subtitle: next.subtitleStreamIndex ?? want.subtitleStreamIndex };
      publishTracks();
      remember();
      last.current.reportedAt = Date.now();
      report('progress');
    } catch {
      if (gen !== castGen.current) return;
      choice.current = before;
      publishTracks();
      // The old stream is gone from the TV once a new load was sent: that counts as the TV failing.
      if (castRef.current !== c) return castFailed();
      Alert.alert(kind === 'audio' ? "Couldn't switch audio" : "Couldn't switch subtitles", 'Try another track.');
    } finally {
      if (gen === castGen.current) {
        castBusy.current = false;
        setSwitching(null);
      }
    }
  };

  /**
   * Loads `c` on the TV. A load the receiver never answers counts as failed, and from here until the TV
   * plays it (castSeen) a timer runs: if it never does, that's a failure too (castFailed).
   */
  const loadOnTv = (client: CastClient, c: CastPlayback) => {
    castClock.set(c.startTime);
    castClock.setPlaying(false);
    clearTimeout(confirmTimer.current);
    loadSentAt.current = Date.now();
    const gen = castGen.current;
    // The client watches the TV until it plays ours and calls back (and files the error report) if it gives
    // up first: error, media dropped, session ended, or nothing for CAST_CONFIRM_MS (cast.native watchLoad).
    const failed = () => {
      if (gen !== castGen.current || castSeen.current || castRef.current !== c) return;
      castActions.current.castFailed();
    };
    return withTimeout(client.load(c, id, failed), CAST_CONFIRM_MS);
  };

  /**
   * The TV couldn't play it (DESIGN: "If the video can't be loaded on the TV, the phone never stays stuck"):
   * the Alert, the video carries on on the phone at the same moment, and the Cast session ends, so the
   * picker shows "This phone" checked and the TV can be picked again straight away.
   */
  const castFailed = () => {
    clearTimeout(confirmTimer.current);
    if (!castRef.current) return;
    castGen.current++;
    castBusy.current = false;
    Alert.alert(`Couldn't play on ${tvName()}`, 'Try again, or watch on this phone.');
    castActions.current.backToPhone();
    casting.end().catch(() => undefined);
  };

  /** Moves the video to the TV at the current moment; if the TV can't play it, the phone carries on. */
  const startCasting = async (client: CastClient) => {
    const pb = current.current;
    if (!pb || mode.current === 'tv') return;
    // Connected from Home or Now Playing: the TV shows the receiver page. A video opens the TV app however
    // the TV was connected (owner, 2026-12-26), so connect again for video first; the video carries on
    // here meanwhile, and the new session's client brings us back to this function.
    if (casting.needsVideoSession?.() && casting.recastForVideo) {
      if (recasting.current) return;
      recasting.current = true;
      casting
        .recastForVideo()
        .catch(() => false)
        .then(() => {
          recasting.current = false;
        });
      return;
    }
    mode.current = 'tv';
    const position = last.current.position;
    const phoneLoaded = p.status === 'readyToPlay' || p.status === 'loading';
    // Paused here when it moved over: it waits on the TV, paused at the same moment (owner, 2026-12-26).
    // A video still starting up (never played yet) plays there.
    // Also a video picked up from a TV that had it paused (opts.startPaused, from the route's `paused`).
    const startPaused = (last.current.started && last.current.paused && !p.playing) || startHeld.current;
    startHeld.current = false;
    p.pause();
    castBusy.current = true;
    const gen = castGen.current;
    setSwitching(`Moving to ${tvName()}`);
    let c: CastPlayback | undefined;
    try {
      c = await castPlaybackInfo(id, {
        startSeconds: position,
        audioStreamIndex: choice.current.audio,
        subtitleStreamIndex: choice.current.subtitle,
        mediaSourceId: pb.mediaSourceId,
        streamBaseUrl: videoUrl,
        hevc: tvTakesHevc(),
      });
      if (startPaused) c = { ...c, startPaused: true };
      if (gen !== castGen.current) return;
      castSeen.current = false;
      tvTimeOk.current = false;
      setTvTime(null);
      castRef.current = c;
      setCast(c);
      await loadOnTv(client, c);
      // Already given up on (the TV dropped it, or casting stopped meanwhile): the phone has it again.
      if (gen !== castGen.current) return;
      // The phone's stream isn't needed any more.
      if (pb.playMethod === 'Transcode' && pb.playSessionId !== c.playSessionId) video.stopTranscode(pb.playSessionId);
      p.replaceAsync(null).catch(() => undefined);
      choice.current = { audio: c.audioStreamIndex ?? choice.current.audio, subtitle: c.subtitleStreamIndex ?? choice.current.subtitle };
      publishTracks();
      // Jellyfin's place moves to the TV's session straight away ("start" waits for the TV to play,
      // and is only sent if the phone never got that far, so the play count doesn't go up twice).
      if (last.current.started) {
        last.current.reportedAt = Date.now();
        report('progress');
      }
    } catch {
      if (gen !== castGen.current) return;
      castGen.current++;
      clearTimeout(confirmTimer.current);
      if (c && c.playMethod === 'Transcode') video.stopTranscode(c.playSessionId);
      castRef.current = null;
      setCast(null);
      mode.current = 'phone';
      Alert.alert(`Couldn't play on ${tvName()}`, 'Try again, or watch on this phone.');
      casting.end().catch(() => undefined);
      if (phoneLoaded) p.play();
      else {
        pendingSeek.current = position > 0 ? position : null;
        p.replaceAsync({ uri: pb.url, contentType: pb.isHls ? 'hls' : 'auto' }).catch(() => setFailed('load'));
      }
      castBusy.current = false;
      setSwitching(null);
    } finally {
      if (gen === castGen.current) {
        castBusy.current = false;
        setSwitching(null);
      }
    }
  };

  /** Brings the video back to the phone where the TV had got to. */
  const backToPhone = async () => {
    const c = castRef.current;
    const pb = current.current;
    if (!c || !pb) return;
    castGen.current++;
    clearTimeout(confirmTimer.current);
    castBusy.current = false;
    castRef.current = null;
    setCast(null);
    mode.current = 'phone';
    const position = last.current.position;
    // Coming back to wait paused (startHeld): a player that starts the new stream by itself before it is
    // ready is paused again (playingChange); onReady shortens this once the stream is in.
    if (startHeld.current) heldUntil.current = Date.now() + CAST_CONFIRM_MS;
    setSwitching('Moving back to this phone');
    setStopping(false);
    // Never left on "Moving back to this phone": if the phone hasn't got going in time, say so (Try again).
    const gen = castGen.current;
    setTimeout(() => {
      if (gen !== castGen.current || mode.current !== 'phone' || pendingSeek.current === null) return;
      pendingSeek.current = null;
      setSwitching(null);
      setFailed('load');
    }, CAST_CONFIRM_MS);
    try {
      let back: VideoPlayback;
      if (dl) {
        // A download goes back to its file on the phone, with the tracks chosen meanwhile.
        if (c.playMethod === 'Transcode') video.stopTranscode(c.playSessionId);
        back = pb;
      } else {
        // Same tracks as on the TV, in this phone's own format; this also ends the TV's transcode.
        back = await switchTracks(
          id,
          { ...pb, playSessionId: c.playSessionId, playMethod: c.playMethod },
          position,
          { audioStreamIndex: choice.current.audio, subtitleStreamIndex: choice.current.subtitle },
          videoUrl,
          target,
        );
        choice.current = { audio: back.audioStreamIndex ?? choice.current.audio, subtitle: back.subtitleStreamIndex ?? choice.current.subtitle };
      }
      current.current = back;
      publishTracks();
      pendingSeek.current = position;
      await p.replaceAsync({ uri: back.url, contentType: back.isHls ? 'hls' : 'auto' });
      // The player only says "ready" when its status changes; straight after a cast that never got going
      // it can still read "ready" from before, so no change comes and the spinner would stay. Check too.
      const since = Date.now();
      const poll = setInterval(() => {
        if (gen !== castGen.current || mode.current !== 'phone' || pendingSeek.current === null) return clearInterval(poll);
        if (Date.now() - since >= 1000 && p.status === 'readyToPlay' && p.duration > 0) {
          clearInterval(poll);
          onReady();
        }
      }, 250);
      AccessibilityInfo.announceForAccessibility('Playing on this phone');
      if (last.current.started) {
        last.current.reportedAt = Date.now();
        report('progress');
      }
    } catch {
      setSwitching(null);
      setFailed('load');
    }
  };
  /** Loads the same tracks again on the TV (after it couldn't play HEVC); the phone takes over if that fails too. */
  const reloadOnTv = async (at?: number) => {
    const c = castRef.current;
    const client = castClientRef.current;
    if (!c || !client) return;
    castBusy.current = true;
    const gen = castGen.current;
    if (at !== undefined) last.current.position = at;
    // A seek in a progressive transcode is a new stream from there (DESIGN: same overlay as a track switch).
    setSwitching(at !== undefined ? 'Jumping there' : `Moving to ${tvName()}`);
    if (at !== undefined) {
      AccessibilityInfo.announceForAccessibility('Jumping there');
      // The line stays until the TV plays from the new moment (cleared where castSeen is set); never longer than this.
      jumping.current = true;
      setTimeout(() => {
        if (jumping.current && gen === castGen.current) {
          jumping.current = false;
          setSwitching(null);
        }
      }, 15_000);
    }
    try {
      const next = await castPlaybackInfo(id, {
        startSeconds: last.current.position,
        audioStreamIndex: choice.current.audio,
        subtitleStreamIndex: choice.current.subtitle,
        mediaSourceId: c.mediaSourceId,
        streamBaseUrl: videoUrl,
        hevc: tvTakesHevc(),
      });
      if (gen !== castGen.current) return;
      castSeen.current = false;
      tvTimeOk.current = false;
      setTvTime(null);
      castRef.current = next;
      setCast(next);
      await loadOnTv(client, next);
      if (gen !== castGen.current) return;
      if (c.playMethod === 'Transcode' && c.playSessionId !== next.playSessionId) video.stopTranscode(c.playSessionId);
      if (last.current.started) {
        last.current.reportedAt = Date.now();
        report('progress');
      }
    } catch {
      jumping.current = false;
      if (gen === castGen.current) castFailed();
    } finally {
      if (gen === castGen.current) {
        castBusy.current = false;
        if (!jumping.current) setSwitching(null);
      }
    }
  };
  const castActions = useRef({ startCasting, backToPhone, reloadOnTv, castFailed });
  castActions.current = { startCasting, backToPhone, reloadOnTv, castFailed };

  // Connecting to a TV moves the video there (once the TV's details are in, for its name and model);
  // disconnecting, from here, the TV or the system's Cast dialog, brings it back.
  useEffect(() => {
    if (!session) return;
    // A speaker (no screen, e.g. still connected from music) never takes the video.
    if (castClient) clientSeen.current = true;
    if (castClient && castDevice?.video && mode.current === 'phone') castActions.current.startCasting(castClient);
    // (A session the TV ended before playing ours is a failure: the client's onFail says so first, with the
    // Alert; one we ended ourselves, e.g. "This phone" in the picker, just comes back here.)
    // Only once this player has had the client: a player reopened from the mini player gets the session a
    // moment after it opens, and taking that for a disconnect brought the video to the phone and sent it to
    // the TV again, which unpaused a paused video (owner, 2026-12-26).
    else if (!castClient && castRef.current && clientSeen.current) {
      // The TV was lost while the phone was locked or the app away (found out now, or just after waking):
      // the video waits here paused. It never starts playing in a pocket or on unlocking.
      if (AppState.currentState !== 'active' || Date.now() - wokeAt.current < 3000) startHeld.current = true;
      castActions.current.backToPhone();
    }
  }, [castClient, castDevice, session]);
  // Reopened from the mini player and the session never shows up (it ended as the player opened): back here.
  useEffect(() => {
    if (!adopted) return;
    const t = setTimeout(() => {
      if (!clientSeen.current && castRef.current) castActions.current.backToPhone();
    }, 4_000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The TV app's own word about our video (tv/app/player.tsx, tv/lib/castPlay.ts). It is what an iPhone
  // goes by at the end of an episode: there the TV's status no longer names our video once it is over
  // (castRules.ts tvStatusFor), and the phone used to take the video back while the TV played on.
  const goneTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** When the app last came to the front (a TV lost while it was away must not start the video here). */
  const wokeAt = useRef(0);
  /** When the TV was last asked what it plays because this phone woke up. */
  const wakeAsked = useRef(0);
  const onTvWord = useRef<(m: Record<string, unknown>) => void>(() => undefined);
  onTvWord.current = (m) => {
    const c = castRef.current;
    if (!c || castDone.current) return;
    // Its answer to our "video.state?" (asked on waking, and when its status shows nothing playing).
    const now = castSeen.current && !castBusy.current ? tvNowFor({ session: c.playSessionId, itemId: id }, m) : null;
    if (now === 'same') return void clearTimeout(goneTimer.current);
    if (now === 'none') {
      // Asked on waking, and nothing of ours plays there any more: the video comes back here, paused.
      // (Asked because the status showed nothing: the wait already running decides, a word may still come.)
      if (Date.now() - wakeAsked.current > 5000 || (castStatus && tvStatusFor(c.playSessionId, castStatus) === 'ours')) return;
      wakeAsked.current = 0;
      clearTimeout(goneTimer.current);
      startHeld.current = true;
      castActions.current.backToPhone();
      return;
    }
    if (now) {
      // The TV moved on by itself while this phone was asleep, maybe more than once: this episode is
      // watched, and the one playing there now is cast at its moment, so it is ours again (same place,
      // paused if it is paused there). Nothing plays on the phone.
      clearTimeout(goneTimer.current);
      handingOn.current = true;
      castDone.current = true;
      last.current.position = c.duration;
      router.replace({ pathname: '/watch-player', params: { id: now.item, start: String(Math.floor(now.position)), ...(now.paused ? { paused: '1' } : {}) } });
      return;
    }
    const word = tvWordFor(c.playSessionId, m);
    if (word !== 'next' && word !== 'finished') return;
    clearTimeout(goneTimer.current);
    castDone.current = true;
    last.current.position = c.duration;
    // "next": the TV has moved on by itself, so this phone follows whatever its own setting says.
    if (word === 'next' && nextUp) playNext();
    else atEnd.current();
  };
  useEffect(() => {
    const off = casting.onTvMessage?.((m) => onTvWord.current(m));
    // Back from sleep (unlocked, or the app brought forward) with a video of ours on the TV: ask what
    // plays there now. Twice: the connection to the TV can take a moment to come back.
    let again: ReturnType<typeof setTimeout> | undefined;
    const ask = () => {
      if (!castRef.current || !castSeen.current || castDone.current) return;
      wakeAsked.current = Date.now();
      casting.askTv?.();
    };
    const woke = AppState.addEventListener('change', (st) => {
      if (st !== 'active') return;
      wokeAt.current = Date.now();
      ask();
      clearTimeout(again);
      again = setTimeout(ask, 1500);
    });
    return () => {
      off?.();
      woke.remove();
      clearTimeout(again);
      clearTimeout(goneTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Follow the TV: report play/pause, notice the end, an error, or someone stopping it there.
  useEffect(() => {
    const c = castRef.current;
    // Over already (the TV app said so, or we moved on): what the status says next is not about us.
    if (!c || castBusy.current || !castStatus || castDone.current) return;
    const about = tvStatusFor(c.playSessionId, castStatus);
    if (about !== 'gone') clearTimeout(goneTimer.current);
    if (about === 'gone' && castSeen.current) {
      // Nothing plays there and the status doesn't say why: the TV app's word decides (onTvWord). If none
      // comes, the video carries on here, as before.
      clearTimeout(goneTimer.current);
      casting.askTv?.();
      goneTimer.current = setTimeout(() => {
        if (castDone.current || castRef.current !== c) return;
        // Never plays here by surprise: it waits paused at the place the TV had got to.
        startHeld.current = true;
        casting.note?.('video-gone', `no word from the TV after ${TV_WORD_WAIT_MS}ms: state=${castStatus.playerState} idleReason=${castStatus.idleReason ?? '-'} at=${Math.round(last.current.position)}/${Math.round(c.duration)}`);
        castActions.current.backToPhone();
      }, TV_WORD_WAIT_MS);
      return;
    }
    if (about !== 'ours') {
      // Something else is playing on the TV now (another phone took it over): carry on here.
      if (castSeen.current) castActions.current.backToPhone();
      // Not playing ours yet, and the receiver has given up and dropped it (an error, or idle with no media
      // left): our load failed. (A different video's status is only the TV catching up; the timer covers it.)
      // Idle with no media just after a load is the TV app not up yet, not a drop (castRules.ts tvDroppedLoad).
      else if (castStatus.playerState === 'idle' && (castStatus.idleReason === 'error' || (!castStatus.playSessionId && tvDroppedLoad(false, Date.now() - loadSentAt.current)))) castActions.current.castFailed();
      return;
    }
    const st = castStatus.playerState;
    castClock.setPlaying(st === 'playing');
    if (st === 'playing' || st === 'paused' || st === 'buffering') {
      // Only playing (or paused) proves the TV can play it: a receiver buffers before it fails.
      if (st === 'buffering') return;
      if (!castSeen.current && st === 'playing') AccessibilityInfo.announceForAccessibility(`Playing on ${tvName()}`);
      if (!castSeen.current) clearTimeout(confirmTimer.current);
      if (jumping.current) {
        jumping.current = false;
        setSwitching(null);
      }
      castSeen.current = true;
      if (st === 'playing' && !last.current.started) {
        last.current.started = true;
        last.current.paused = false;
        last.current.reportedAt = Date.now();
        report('start');
      } else if (last.current.paused !== (st === 'paused')) {
        last.current.paused = st === 'paused';
        report('progress');
      }
      return;
    }
    if (st !== 'idle') return;
    if (castStatus.idleReason === 'error' && !castSeen.current && tvTakesHevc()) {
      // Never started: maybe the TV can't decode HEVC after all. One more go in H.264.
      noHevc.current = true;
      castActions.current.reloadOnTv();
    } else if (castStatus.idleReason === 'error') castActions.current.castFailed();
    else if (!castSeen.current) return;
    else if (castStatus.idleReason === 'finished') {
      // Saved as played to the end (the TV's position can read 0 once it's idle), so it counts as watched.
      castDone.current = true;
      last.current.position = c.duration;
      // The TV app moved on to the next episode by itself (its Next episode button, or its own setting):
      // follow it whatever this phone's setting says, or the controls here go away while the TV plays on.
      if (movesOnAfterCast({ hasNext: !!nextUp, autoplay, tvMovedOn: casting.tvMovedOn?.(c.playSessionId) ?? false })) playNext();
      else atEnd.current();
    }
    else if (castStatus.idleReason === 'interrupted') castActions.current.backToPhone();
    // Stopped from the TV's own controls: disconnect, which brings the video back here.
    else casting.end().catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [castStatus]);

  // The TV's position is what gets saved (once our stream is really playing there). Only new reports count:
  // the one already in the feed when the player opens can be old (it's kept between reports).
  const feedSeen = useRef(false);
  useEffect(() => {
    if (!feedSeen.current) {
      feedSeen.current = true;
      return;
    }
    if (castDone.current) return;
    const c = castRef.current;
    if (!c || !castSeen.current || castBusy.current || castPosition === null || tvSeekTimer.current) return;
    // The TV counts from the stream's start; a progressive transcode starts at c.streamOffset.
    const at = castPosition + c.streamOffset;
    if (!tvTimeOk.current && Math.abs(at - c.startTime) > 30) return;
    tvTimeOk.current = true;
    castClock.set(at);
    last.current.position = at;
    setTvTime(at);
  }, [castPosition]);
  // About once a second while the TV plays: where its clock says it is (between, or without, its reports).
  useEffect(() => {
    if (!cast) return;
    const timer = setInterval(() => {
      const c = castRef.current;
      if (castDone.current || !c || !castSeen.current || castBusy.current || tvSeekTimer.current) return;
      const at = Math.min(castClock.now(), c.duration || Infinity);
      if (Math.abs(at - last.current.position) < 0.25) return;
      last.current.position = at;
      setTvTime(at);
    }, 1000);
    return () => clearInterval(timer);
  }, [cast, castClock]);

  // Only the TV's status for our stream counts (until it loads, it may still describe the last video).
  const tvState = castStatus && cast && castStatus.playSessionId === cast.playSessionId ? castStatus.playerState : null;
  const remote: RemoteTransport | undefined =
    cast && castClient
      ? {
          playing: tvState === 'playing',
          loading: !(tvState === 'playing' || tvState === 'paused'),
          time: tvTime ?? cast.startTime,
          duration: cast.duration,
          play: () => void castClient.play().catch(() => undefined),
          pause: () => void castClient.pause().catch(() => undefined),
          seek: (seconds) => {
            last.current.position = seconds;
            castClock.set(seconds);
            tvTimeOk.current = true; // a seek only reaches our stream, so what follows is ours
            setTvTime(seconds);
            if (cast.seekByReload) {
              // A live transcode can't be seeked in: a new one from there, once the taps (±10 s) settle.
              clearTimeout(tvSeekTimer.current);
              tvSeekTimer.current = setTimeout(() => {
                tvSeekTimer.current = undefined;
                castActions.current.reloadOnTv(last.current.position);
              }, 700);
            } else castClient.seek(seconds - cast.streamOffset).catch(() => undefined);
          },
        }
      : undefined;

  // The sheet calls back into this player while it's open: registered once, always calling the
  // latest chooseTrack (a new registration on every render would loop through the shared store).
  const chooseRef = useRef(chooseTrack);
  chooseRef.current = chooseTrack;
  useEffect(() => {
    useVideoTracks.setState({ choose: (kind, index) => void chooseRef.current(kind, index) });
    return () => useVideoTracks.setState({ choose: null });
  }, []);

  return {
    player: p,
    item: itemData,
    download: dl,
    waiting: !adopted && (info.isLoading || (!dl && hasServer && !me.isFetched)),
    failed: info.isError || !!failure,
    error: info.isError ? playbackInfoFailure(info.error) : failure,
    playMethod: (castRef.current ?? current.current)?.playMethod ?? null,
    // The phone's stream (a cast stream doesn't carry them).
    transcodeReasons: castRef.current ? undefined : current.current?.transcodeReasons,
    retrying: info.isRefetching,
    retry: () => {
      setFailure(null);
      info.refetch();
    },
    switching,
    overlaySub,
    casting: cast
      ? {
          deviceName: tvName(),
          stopping,
          stop: () => {
            setStopping(true);
            casting.end().catch(() => setStopping(false));
          },
        }
      : null,
    remote,
    streamDuration: current.current?.durationSeconds ?? 0,
    isEpisode,
    segments: segs,
    nextUp,
    autoplay,
    playNext,
    seek: (to) => (remote ? remote.seek(to) : (p.currentTime = to)),
  };
}
