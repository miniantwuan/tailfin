// Moving focus from code (react-native-tvos adds requestTVFocus to every View's ref; the web preview
// has the DOM's focus()). Used for "Back moves focus to the nav", restoring focus on return, and the
// player's Up/Down showing the controls with a chosen button focused.
import { useCallback, useRef } from 'react';

type Focusable = { requestTVFocus?: () => void; focus?: () => void } | null;

export function requestFocus(target: unknown) {
  const t = target as Focusable;
  if (!t) return;
  if (typeof t.requestTVFocus === 'function') t.requestTVFocus();
  else if (typeof t.focus === 'function') t.focus();
}

/**
 * Closing a panel or menu: focus goes back to what opened it BEFORE the panel leaves the screen. If the
 * panel went first, its focused row vanished and Android put focus on a default (the page's Play button)
 * for a moment before the page moved it: a visible hop (owner's Shield, 2026-12-19). `target` is read
 * again after closing, in case what opened the menu was redrawn by the menu's own action.
 */
export function handFocusBack(target: () => unknown, close: () => void) {
  requestFocus(target());
  setTimeout(() => {
    close();
    setTimeout(() => requestFocus(target()), 50);
  }, 30);
}

/** A ref plus a function that focuses it (after the next frame, so a just-shown view exists). */
export function useFocusRef<T = unknown>() {
  const ref = useRef<T | null>(null);
  const focusNow = useCallback(() => {
    requestAnimationFrame(() => requestFocus(ref.current));
  }, []);
  return [ref, focusNow] as const;
}
