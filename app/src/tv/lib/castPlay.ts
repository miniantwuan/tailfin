// A video cast from the phone, on the TV's side (lib/castReceiver.ts is the native half): the root layout
// opens the player for it, and the player tells the phone what it is doing and takes the phone's play,
// pause, seek and stop. The TV plays the item itself, with its own sign-in, tracks and resume reports;
// the stream address the phone sent is not used.
//
// The phone built its load for a receiver page (lib/jellyfin.ts castPlaybackInfo), so its clock may start
// part-way into the item (CastVideoData.offset, only when the server's CAST_VIDEO is "mp4"). Times going to
// the phone have that taken off, and times coming from it have it added back.
//
// Never seen on a TV (docs/STATUS.md). Does nothing in a build without the receiver (isAvailable() false).
import type { VideoPlayer } from 'expo-video';
import { router, usePathname } from 'expo-router';
import { useEffect, useRef } from 'react';
import { addCommandListener, addLoadListener, addMessageListener, castLoadData, endPlayback, isAvailable, sendMessage, setAcceptsCasts, setPlayback, takePendingLoad, type CastReceiverLoad } from './castReceiver';

/** A line in the TV's log (logcat, tag ReactNativeJS) for following a cast from outside. States and ids' tails only. */
export const castLog = (line: string) => console.log(`[TailfinCast] ${line}`);
const tail = (s: string) => s.slice(-6);

/**
 * What the TV's player shows now, for a phone that asks ("video.state?") after being asleep while the TV
 * moved on by itself. `session` is the cast it plays (none for the TV's own playback); `from` the cast it
 * came from, kept through every next episode the TV started by itself.
 */
export interface TvVideoNow {
  item: string;
  position: number;
  paused: boolean;
  session?: string;
  from?: string;
}
let videoNow: (() => TvVideoNow) | null = null;
/** The TV player registers itself while it is up (and takes itself out, if it is still the one, when it goes). */
export function setTvVideoNow(get: (() => TvVideoNow) | null, was?: (() => TvVideoNow) | null) {
  if (get === null && was && videoNow !== was) return;
  videoNow = get;
}
function answerVideoState() {
  const now = videoNow?.();
  castLog(`video.state? asked: ${now ? `item=${tail(now.item)} at=${Math.round(now.position)} ${now.paused ? 'paused' : 'playing'} ${now.session ? `cast=${tail(now.session)}` : `own, from=${now.from ? tail(now.from) : '-'}`}` : 'no video'}`);
  void sendMessage(now ? { type: 'video.now', item: now.item, position: now.position, paused: now.paused, session: now.session ?? null, from: now.from ?? null } : { type: 'video.now', item: null });
}

/** The player route's params for a cast: `cast` is the phone's play session, `castOffset` its clock's start, `castPaused` set when it starts paused. */
function playerParams(load: CastReceiverLoad) {
  const data = castLoadData(load);
  const offset = Math.max(0, Number(data?.offset) || 0);
  return {
    // The phone was paused when it cast this: the video waits here paused, at the same moment.
    ...(data?.paused === true ? { castPaused: '1' } : {}),
    id: load.itemId,
    start: String(Math.max(0, Math.floor(load.startSeconds + offset))),
    cast: load.playSessionId || 'cast',
    castOffset: String(offset),
  };
}

/**
 * In the root layout. While signed in, casts from the phone's video player may open this app, and each one
 * opens the player (replacing a video already playing). Signed out, Google uses the receiver page instead.
 */
export function useCastArrivals(ready: boolean, signedIn: boolean) {
  const pathname = usePathname();
  const path = useRef(pathname);
  path.current = pathname;
  useEffect(() => {
    // Not before the saved sign-in has been read: a cast arriving at start must not see "signed out".
    if (ready) setAcceptsCasts(signedIn);
  }, [ready, signedIn]);
  useEffect(() => {
    if (!ready || !signedIn || !isAvailable()) return;
    let gone = false;
    const open = (load: CastReceiverLoad, again = true) => {
      if (gone) return;
      const params = playerParams(load);
      castLog(`video load: open player item=${tail(params.id)} session=${tail(params.cast)} start=${params.start} over=${path.current}`);
      try {
        if (path.current === '/player') router.replace({ pathname: '/player', params });
        else router.push({ pathname: '/player', params });
      } catch {
        // The app was started by this cast and the first screen isn't up yet: once more, shortly.
        if (again) setTimeout(() => open(load, false), 1000);
      }
    };
    const sub = addLoadListener((load) => open(load));
    // A phone back from sleep asks what plays here now.
    const asks = addMessageListener((m) => {
      if (m.type === 'video.state?') answerVideoState();
    });
    // The cast that started the app arrived before anything listened.
    void takePendingLoad().then((load) => load && open(load));
    return () => {
      gone = true;
      sub.remove();
      asks.remove();
    };
  }, [ready, signedIn]);
}

/** How far the position we told the phone may drift from the player's before it is told again (a seek, a stall). */
const RESYNC_SECONDS = 1.5;

/**
 * In the TV player, for a video that came from a cast (`cast` set). Reports playing, paused or buffering
 * with the position and length whenever they change, and when the position jumps; obeys the phone; and on
 * leaving says why the video is over (finished, stopped here, or it couldn't play).
 */
export function useCastReporter(o: {
  cast: string | undefined;
  offset: number;
  player: VideoPlayer;
  playing: boolean;
  loading: boolean;
  time: number;
  duration: number;
  title: string;
  subtitle?: string;
  failed: boolean;
  seek: (seconds: number) => void;
  exit: () => void;
}): { finishing: () => void } {
  const on = !!o.cast && isAvailable();
  const session = o.cast ?? '';
  const latest = useRef(o);
  latest.current = o;
  const sent = useRef<{ state: string; position: number; at: number; duration: number; title: string } | null>(null);
  const ended = useRef(false);
  const reported = useRef(false);

  // The state, and the position when it has moved by more than the clock explains.
  useEffect(() => {
    if (!on || o.failed || !(o.duration > 0) || !o.title) return;
    const state = o.loading ? 'buffering' : o.playing ? 'playing' : 'paused';
    const position = Math.max(0, o.time - o.offset);
    const duration = Math.max(0, o.duration - o.offset);
    const last = sent.current;
    const expected = last ? last.position + (last.state === 'playing' ? (Date.now() - last.at) / 1000 : 0) : NaN;
    if (last && last.state === state && last.duration === duration && last.title === o.title && Math.abs(expected - position) < RESYNC_SECONDS) return;
    sent.current = { state, position, at: Date.now(), duration, title: o.title };
    reported.current = true;
    void setPlayback({ session, state, positionMs: Math.round(position * 1000), durationMs: Math.round(duration * 1000), title: o.title, subtitle: o.subtitle });
  }, [on, session, o.failed, o.loading, o.playing, o.time, o.duration, o.offset, o.title, o.subtitle]);

  // It couldn't play here: the phone takes the video back.
  useEffect(() => {
    if (!on || !o.failed) return;
    reported.current = false;
    sent.current = null;
    castLog(`video end: error session=${tail(session)}`);
    void sendMessage({ type: 'video.end', session, reason: 'error' });
    void endPlayback('error', session);
  }, [on, session, o.failed]);

  useEffect(() => {
    if (!on) return;
    const p = o.player;
    const end = p.addListener('playToEnd', () => {
      ended.current = true;
    });
    const commands = addCommandListener((c) => {
      const now = latest.current;
      if (c.type === 'play') p.play();
      else if (c.type === 'pause') p.pause();
      else if (c.type === 'seek') now.seek(Math.max(0, c.positionMs / 1000 + now.offset));
      else if (c.type === 'stop') now.exit();
    });
    return () => {
      end.remove();
      commands.remove();
      // Leaving the player: over, or stopped from here (Back) or from the phone. After an error it was said already.
      if (!reported.current) return;
      const reason = ended.current ? 'finished' : 'stopped';
      castLog(`video end: ${reason} session=${tail(session)} at=${Math.round(latest.current.time)}/${Math.round(latest.current.duration)}`);
      // In words too: an iPhone's status no longer names the video once it is over (castRules.ts tvStatusFor).
      void sendMessage({ type: 'video.end', session, reason });
      void endPlayback(reason, session);
    };
  }, [on, session, o.player]);

  // Moving on to the next episode counts as finished, not stopped: the phone then casts the next one
  // (and if the phone is asleep, the TV's own next episode simply plays).
  return {
    finishing: () => {
      ended.current = true;
    },
  };
}
