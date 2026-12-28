// The TV's position, shared by everything that follows a Cast device (music, the video player, the video
// mini player). One root component (CastBridge in musicCast.ts) is the only reader of useCastPosition.
//
// Why only one: react-native-google-cast keeps a single, app-wide progress timer. Each useStreamPosition
// that goes away (the video player closing, a session object being swapped) turns that timer off for
// every other reader, and on iPhone it only comes back on the TV's next status change (a song change,
// play/pause). So a second reader closing left the music's time standing still on the phone.
//
// Even with one reader, iOS suspends the Cast session in the background, and when it resumes the timer
// again waits for the next status. So each follower also keeps a tvClock: the last position the TV
// reported (or one we know: a load's start, a seek, a new song at 0), moved on by the time since while
// the TV plays, read about once a second.
import { create } from 'zustand';

/** Seconds into what the TV plays, as it last reported (null with nothing loaded). Set by CastBridge. */
export const useCastFeed = create<{ position: number | null }>(() => ({ position: null }));

export interface TvClock {
  /** A position the TV reported, or one we know (a load's start, a seek, a new song at 0). */
  set(position: number): void;
  /** The TV is playing (the clock moves only then). */
  setPlaying(playing: boolean): void;
  /** Where the TV should be now. */
  now(): number;
}

export function tvClock(): TvClock {
  let pos = 0;
  let at = Date.now();
  let playing = false;
  const now = () => (playing ? pos + (Date.now() - at) / 1000 : pos);
  return {
    set(position) {
      pos = position;
      at = Date.now();
    },
    setPlaying(p) {
      if (p === playing) return;
      pos = now();
      at = Date.now();
      playing = p;
    },
    now,
  };
}

/** Rejects after `ms` if `p` hasn't settled (a Cast command the TV never answers). */
export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timed out')), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/** How long a load may take before the TV is playing it: past this it counts as failed. */
export const CAST_CONFIRM_MS = 30_000;
