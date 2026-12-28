// Remote keys (react-native-tvos useTVEventHandler), as Android TV sends them (ReactAndroidHWInputDeviceHelper
// in react-native-tvos 0.88.1-0): by default only key-up events. A tap arrives once, on release ("left"). A
// held arrow or Select arrives as one "longLeft" when the hold is noticed (key down, after about 300 ms) and
// one last "longLeft" on release (key up), with nothing in between. The other keys (rewind, fast-forward,
// play/pause) have no hold detection: holding one is a single tap, on release. eventKeyAction is Android's KeyEvent action as a number (0 down, 1 up), typed as a string.
//
// The web preview has no TV events: the arrow keys and Space stand in there (as taps).
import { useEffect, useRef } from 'react';
import { Platform, useTVEventHandler } from 'react-native';

export type RemoteKey = 'select' | 'left' | 'right' | 'up' | 'down' | 'playPause' | 'play' | 'pause' | 'rewind' | 'fastForward';

export interface RemotePress {
  key: RemoteKey;
  /** Held down: once when the hold starts (`released` false), then once on release (`released` true). */
  held: boolean;
  released: boolean;
}

const TAPS: readonly string[] = ['select', 'left', 'right', 'up', 'down', 'playPause', 'play', 'pause', 'rewind', 'fastForward'];
const HELD: Record<string, RemoteKey> = {
  longLeft: 'left',
  longRight: 'right',
  longUp: 'up',
  longDown: 'down',
  longSelect: 'select',
  longRewind: 'rewind',
  longFastForward: 'fastForward',
  longPlayPause: 'playPause',
};

export function useRemote(handler: (press: RemotePress) => void) {
  const latest = useRef(handler);
  latest.current = handler;
  const tv = Platform.isTV && typeof useTVEventHandler === 'function';
  // Called on every render or never: whether this is a TV doesn't change while the app runs.
  if (tv) {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    useTVEventHandler((evt) => {
      if (!evt) return;
      const released = Number(evt.eventKeyAction) !== 0;
      if (HELD[evt.eventType]) latest.current({ key: HELD[evt.eventType], held: true, released });
      else if (TAPS.includes(evt.eventType)) latest.current({ key: evt.eventType as RemoteKey, held: false, released: true });
    });
  }
  // eslint-disable-next-line react-hooks/rules-of-hooks
  useEffect(() => {
    if (tv || Platform.OS !== 'web' || typeof window === 'undefined') return;
    const map: Record<string, RemoteKey> = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down', ' ': 'playPause' };
    const onKey = (e: KeyboardEvent) => {
      const key = map[e.key];
      if (key) latest.current({ key, held: false, released: true });
    };
    window.addEventListener('keyup', onKey);
    return () => window.removeEventListener('keyup', onKey);
  }, [tv]);
}
