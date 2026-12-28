// A video left playing on the TV after the player closed (DESIGN.md Watch › Player › "Cast": "Closing the
// player while casting leaves the video playing on the TV").
//
// The video player hands the TV's video over here as it closes (adopt) and takes it back when it reopens
// from the mini player (take). In between this module owns it: it keeps Jellyfin's progress current
// (every 10 s, and on play/pause), follows the TV's clock for the mini player, and lets go when the
// video ends there, casting stops, something else is played on the TV, or music starts (stopForMusic).
// When an episode ends there it moves on like the player does (moveOn): the next episode is cast and the
// mini player carries on with it. Otherwise, at the end the mini player just goes away.
//
// Fed by CastBridge (musicCast.ts), the one component that reads the Cast hooks.
import { AppState } from 'react-native';
import { create } from 'zustand';
import { endCasting, onCastMessage, sendCastMessage } from './cast';
import { movesOnAfterCast, TV_WORD_WAIT_MS, tvMovedOnFor, tvNowFor, tvStatusFor, tvWordFor } from './castRules';
import { tvClock } from './castFeed';
import type { CastClient, CastStatus, CastVideoData } from './castTypes';
import { castPlaybackInfo, video, videoImageUrl, type CastPlayback, type VideoPlayback } from './jellyfin';
import { videoTitles } from '../components/VideoTile';
import { resumeSeconds } from './watch';
import { queryClient } from './queryClient';

const REPORT_EVERY_MS = 10_000;

/** What the player hands over: enough to keep reporting, show the mini player, and reopen the player. */
export interface TvVideo {
  itemId: string;
  title: string;
  subtitle?: string;
  /** For the mini player (square; a poster crops best). */
  art?: string;
  /** The TV's stream. */
  cast: CastPlayback;
  /**
   * The phone's own stream (the player needs it to bring the video back to the phone later). Missing for a
   * video picked up after the app was reopened (adoptResumed): then reopening the player starts afresh.
   */
  phone?: VideoPlayback;
  choice: { audio?: number; subtitle?: number };
  /** Jellyfin has had "start" for this viewing (and heard it). */
  started: boolean;
  startHeard: boolean;
  /** Where "finished" begins (the credits), for counting the viewing as watched when casting stops. */
  finishedFrom: number;
  /** An episode: when it ends on the TV, the next one may follow (moveOn). */
  episode?: boolean;
  /** For the next episode's stream: the phone's video address, and whether this TV takes HEVC. */
  streamBaseUrl?: string;
  hevc?: boolean;
}

interface VideoCastState {
  /** The video on the TV while the player is closed, or null. */
  video: TvVideo | null;
  device: string | null;
  playing: boolean;
  position: number;
}
export const useVideoCast = create<VideoCastState>(() => ({ video: null, device: null, playing: false, position: 0 }));

let client: CastClient | null = null;
let current: TvVideo | null = null;
let paused = false;
let lastReport = 0;
let ticker: ReturnType<typeof setInterval> | undefined;
/** Our next episode was sent to the TV and hasn't shown up in its status yet: what it says meanwhile is the last one's. */
let awaiting = false;
/** The TV app's last "video.next": it moved on from this play session by itself (tv/app/player.tsx). */
let movedOn: { session: string; at: number } | null = null;
/** When the TV was last asked what it plays because the phone woke up. */
let wakeAsked = 0;
const askTv = () => void sendCastMessage({ type: 'video.state?' }).catch(() => false);
// Back from sleep with a video of ours on the TV and the player closed: ask what plays there now (twice:
// the connection to the TV can take a moment to come back).
let askAgain: ReturnType<typeof setTimeout> | undefined;
AppState.addEventListener('change', (st) => {
  if (st !== 'active') return;
  const ask = () => {
    if (!current || awaiting) return;
    wakeAsked = Date.now();
    askTv();
  };
  ask();
  clearTimeout(askAgain);
  askAgain = setTimeout(ask, 1500);
});
/** Waiting for the TV app's word after its status showed nothing playing (castRules.ts tvStatusFor). */
let goneTimer: ReturnType<typeof setTimeout> | undefined;
onCastMessage((m) => {
  if (m.type === 'video.next' && typeof m.session === 'string') movedOn = { session: m.session, at: Date.now() };
  // The video we follow with the player closed: the TV app says it is over (an iPhone can't tell from the
  // status), so the mini player moves on to the next episode or goes away now.
  const v = current;
  if (!v) return;
  // Its answer to "video.state?" (asked on waking, and when its status shows nothing playing).
  const now = awaiting ? null : tvNowFor({ session: v.cast.playSessionId, itemId: v.itemId }, m);
  if (now === 'same') return void clearTimeout(goneTimer);
  if (now === 'none') {
    // Asked on waking and nothing of ours plays there: the viewing is over. (Asked because the status
    // showed nothing: the wait already running decides.)
    if (Date.now() - wakeAsked > 5000) return;
    wakeAsked = 0;
    clearTimeout(goneTimer);
    return finish(false);
  }
  if (now) {
    // The TV moved on by itself while the phone slept: follow to the episode playing there, at its moment.
    clearTimeout(goneTimer);
    // What the TV answers to an ask already on its way is about the old video: it must not count against the new one.
    wakeAsked = 0;
    clearTimeout(askAgain);
    return finish(true, now);
  }
  const word = tvWordFor(v.cast.playSessionId, m);
  if (word !== 'next' && word !== 'finished') return;
  clearTimeout(goneTimer);
  finish(true);
});
/** Whether the TV app said it moved on from this play session to the next episode (just now). */
export const tvMovedOn = (session: string) => tvMovedOnFor(movedOn, session, Date.now());
const clock = tvClock();

function report(kind: 'start' | 'progress' | 'stopped', v: TvVideo, position: number, isPaused: boolean) {
  // A "start" sent from here (handed over before Jellyfin had one) needs its "stopped" at the end too.
  if (kind === 'start') v.started = true;
  return video
    .reportVideo(kind, {
      itemId: v.itemId,
      playSessionId: v.cast.playSessionId,
      mediaSourceId: v.cast.mediaSourceId,
      playMethod: v.cast.playMethod,
      audioStreamIndex: v.choice.audio,
      subtitleStreamIndex: v.choice.subtitle,
      positionSeconds: position,
      isPaused,
    })
    .then((ok) => {
      if (ok && kind === 'start' && current === v) v.startHeard = true;
      return ok;
    });
}

function tick() {
  const v = current;
  if (!v) return;
  const position = Math.min(clock.now(), v.cast.duration || Infinity);
  useVideoCast.setState({ position });
  if (Date.now() - lastReport >= REPORT_EVERY_MS - 500) {
    lastReport = Date.now();
    // "start" again until Jellyfin has heard one.
    report(v.startHeard ? 'progress' : 'start', v, position, paused);
  }
}

/** The player closed while the video plays on the TV: from here on this module follows it. */
export function adopt(v: TvVideo, position: number, isPaused: boolean, waiting = false) {
  current = v;
  // Set before anything hears of the new video: the store tells its listeners at once.
  awaiting = waiting;
  paused = isPaused;
  clock.set(position);
  clock.setPlaying(!isPaused);
  lastReport = Date.now();
  useVideoCast.setState({ video: v, playing: !isPaused, position });
  clearInterval(ticker);
  ticker = setInterval(tick, 1000);
}

/** The player reopened from the mini player: it takes the video back (no "stopped"; the viewing carries on). */
export function take(itemId: string): { video: TvVideo; position: number; paused: boolean } | null {
  const v = current;
  if (!v || v.itemId !== itemId) return null;
  // Picked up after a relaunch: we don't have the phone's stream, so the player starts like any other
  // (from the mini player's `start`) and moves it to the still-connected TV afresh. This viewing ends here.
  if (!v.phone) {
    finish(false);
    return null;
  }
  const position = clock.now();
  release();
  return { video: v, position, paused };
}

/**
 * The app was closed and reopened while our video played on the TV (the Cast SDK resumed the session):
 * follow it again from what the load told the TV (castVideoData). Jellyfin already had "start" for it.
 */
export function adoptResumed(d: CastVideoData, tvPosition: number, isPaused: boolean) {
  const cast: CastPlayback = {
    url: '',
    contentType: 'video/mp4',
    streamType: 'buffered',
    duration: d.duration,
    startTime: d.offset + tvPosition,
    streamOffset: d.offset,
    seekByReload: d.seekByReload,
    metadata: { type: d.subtitle ? 'tvShow' : 'movie', title: d.title, images: d.art ? [{ url: d.art }] : [] },
    textTracks: [],
    playSessionId: d.playSessionId,
    mediaSourceId: d.mediaSourceId,
    playMethod: d.playMethod,
    audioStreamIndex: d.audio,
    subtitleStreamIndex: d.sub,
    audioTracks: [],
    subtitleTracks: [],
  };
  adopt(
    { itemId: d.itemId, title: d.title, subtitle: d.subtitle, art: d.art, cast, choice: { audio: d.audio, subtitle: d.sub }, started: true, startHeard: true, finishedFrom: Infinity, episode: !!d.subtitle },
    d.offset + tvPosition,
    isPaused,
  );
}

function release() {
  clearInterval(ticker);
  clearTimeout(goneTimer);
  current = null;
  awaiting = false;
  useVideoCast.setState({ video: null, playing: false, position: 0 });
}

/** The viewing is over (ended, stopped, or the TV was taken for something else): Jellyfin hears where it got to. */
function finish(ended: boolean, follow?: { item: string; position: number; paused: boolean }) {
  const v = current;
  if (!v) return;
  const at = clock.now();
  const finished = ended || (v.cast.duration > 0 && at >= v.finishedFrom);
  // Played to the end (or into the credits) is saved at the full length, which counts as watched.
  const position = finished && v.cast.duration ? v.cast.duration : at;
  release();
  const saved = v.started ? report('stopped', v, position, true) : Promise.resolve(false);
  if (!v.started && v.cast.playMethod === 'Transcode') video.stopTranscode(v.cast.playSessionId);
  saved
    .then(async (ok) => {
      if (!ok && finished) await video.setPlayed(v.itemId, true);
    })
    .catch(() => undefined)
    .finally(() => queryClient.invalidateQueries({ queryKey: ['video'] }));
  // The episode ended on the TV: the next one follows, as it does with the player open.
  if (ended && client && (follow || v.episode)) void moveOn(v, client, follow);
}

/**
 * The episode ended on the TV while the player was closed: cast the next one and keep following it, when
 * the person plays episodes automatically or the TV app has already moved on by itself (castRules.ts
 * movesOnAfterCast). The TV app plays the item itself, so if it is already on that episode this only makes
 * it ours again. Anything else taking the TV meanwhile (music, another video, casting stopped) wins.
 */
async function moveOn(v: TvVideo, c: CastClient, follow?: { item: string; position: number; paused: boolean }) {
  const still = () => client === c && !current;
  try {
    // `follow`: the TV already plays a later episode by itself (the phone was asleep): that one, where it is.
    const [next, autoplay] = follow
      ? [await video.item(follow.item).catch(() => null), true]
      : await Promise.all([video.nextEpisode(v.itemId).catch(() => null), video.autoplayNext().catch(() => false)]);
    if (!next || !still() || !movesOnAfterCast({ hasNext: true, autoplay, tvMovedOn: tvMovedOn(v.cast.playSessionId) })) return;
    const from = follow ? Math.floor(follow.position) : Math.floor(resumeSeconds(next));
    const loaded = await castPlaybackInfo(next.Id, { startSeconds: from, streamBaseUrl: v.streamBaseUrl, hevc: v.hevc });
    const cast = follow?.paused ? { ...loaded, startPaused: true } : loaded;
    if (!still()) {
      if (cast.playMethod === 'Transcode') video.stopTranscode(cast.playSessionId);
      return;
    }
    const t = videoTitles(next);
    const mine: TvVideo = {
      itemId: next.Id,
      title: t.title ?? cast.metadata.title,
      subtitle: t.subtitle,
      art: videoImageUrl(next, 'poster', 200) ?? videoImageUrl(next, 'backdrop', 400),
      cast,
      choice: { audio: cast.audioStreamIndex, subtitle: cast.subtitleStreamIndex },
      started: false,
      startHeard: false,
      // Without its segments here, only the very end counts as finished.
      finishedFrom: Infinity,
      episode: true,
      streamBaseUrl: v.streamBaseUrl,
      hevc: v.hevc,
    };
    adopt(mine, cast.startTime, !!follow?.paused, true);
    clock.setPlaying(false);
    // The TV never played it: the mini player goes away, as at any end.
    const failed = () => {
      if (current === mine) finish(false);
    };
    c.load(cast, next.Id, failed).catch(failed);
  } catch {
    // No next episode to be had (offline, the server said no): the viewing ended with the last one.
  }
}

/** Play/pause from the mini player. */
export function toggleTvVideo() {
  const c = client;
  if (!c || !current) return;
  const play = !useVideoCast.getState().playing;
  useVideoCast.setState({ playing: play });
  (play ? c.play() : c.pause()).catch(() => undefined);
}

/** Music is starting (on the TV): the video there stops first. */
export function stopForMusic() {
  if (!current) return;
  client?.stop().catch(() => undefined);
  finish(false);
}

// ---------- Fed by CastBridge ----------

export function onVideoCastClient(c: CastClient | null, device: string | null) {
  client = c;
  useVideoCast.setState({ device });
  // Casting stopped (from the TV, the picker, or the phone lost it): the video's viewing ends here.
  if (!c) finish(false);
}

export function onVideoCastStatus(s: CastStatus | null) {
  const v = current;
  if (!v || !s) return;
  // Our next episode is on its way there: until the TV shows it, its status is still the last one's.
  if (awaiting) {
    if (s.playSessionId !== v.cast.playSessionId || s.playerState === 'idle') return;
    awaiting = false;
  }
  const about = tvStatusFor(v.cast.playSessionId, s);
  if (about !== 'gone') clearTimeout(goneTimer);
  if (about === 'gone') {
    // Nothing plays there and the status doesn't say why: the TV app's word decides (above). If none
    // comes, the viewing ends here, as before.
    clearTimeout(goneTimer);
    askTv();
    goneTimer = setTimeout(() => {
      if (current === v) finish(false);
    }, TV_WORD_WAIT_MS);
    return;
  }
  if (about === 'taken') {
    // Something else plays there now (music, another phone).
    finish(false);
    return;
  }
  const st = s.playerState;
  if (st === 'playing' || st === 'paused') {
    const nowPaused = st === 'paused';
    clock.setPlaying(!nowPaused);
    useVideoCast.setState({ playing: !nowPaused });
    if (nowPaused !== paused) {
      paused = nowPaused;
      lastReport = Date.now();
      report(v.startHeard ? 'progress' : 'start', v, clock.now(), paused);
    }
    return;
  }
  if (st === 'buffering' || st === 'loading') {
    clock.setPlaying(false);
    return;
  }
  if (st !== 'idle') return;
  if (s.idleReason === 'finished') return finish(true);
  // Stopped from the TV's own controls: disconnect, like the player does.
  if (s.idleReason === 'cancelled') endCasting().catch(() => undefined);
  finish(false);
}

export function onVideoCastPosition(tvPosition: number | null) {
  if (!current || tvPosition === null) return;
  // The TV counts from the stream's start; a progressive transcode starts at streamOffset.
  const position = tvPosition + current.cast.streamOffset;
  // Only plausible positions for this stream (right after a hand-over it can't be the last video's).
  if (Math.abs(position - clock.now()) > 60 && tvPosition < 1) return;
  clock.set(position);
  useVideoCast.setState({ position });
}
