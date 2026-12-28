// Coming back to a music page or Library puts focus on whatever opened the next screen (DESIGN.md §9
// "Where focus goes"): tiles and song rows report themselves when focused, and the screen asks for focus
// on the last one when it is shown again (after Now Playing, an album, an artist).
import { useFocusEffect } from 'expo-router';
import { createContext, useCallback, useContext, useMemo, useRef, type ReactNode } from 'react';
import { requestFocus } from './focus';

const Ctx = createContext<(node: unknown) => void>(() => undefined);

/** Called by a tile or row with its own view when it takes focus. Does nothing outside a ReturnFocus. */
export const useNoteFocus = () => useContext(Ctx);

export function ReturnFocus({ children }: { children: ReactNode }) {
  const last = useRef<unknown>(null);
  const visits = useRef(0);
  useFocusEffect(
    useCallback(() => {
      visits.current += 1;
      if (visits.current <= 1 || !last.current) return;
      const timers = [setTimeout(() => requestFocus(last.current), 60), setTimeout(() => requestFocus(last.current), 350)];
      return () => timers.forEach(clearTimeout);
    }, []),
  );
  const note = useMemo(() => (node: unknown) => {
    last.current = node;
  }, []);
  return <Ctx.Provider value={note}>{children}</Ctx.Provider>;
}
