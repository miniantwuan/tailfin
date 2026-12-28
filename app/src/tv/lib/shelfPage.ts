// A page of rows that scrolls itself (DESIGN.md §9 "Focus"), shared by the music Home: the row with focus
// glides to the middle of the screen, coming back puts focus on the tile that opened the page, and Up/Down
// have the same safety net as Watch (when a press leaves focus where it was, the page moves it to the next
// or previous row). Android's own scrolling is off on the page's ScrollView, as on Watch.
import { useFocusEffect } from 'expo-router';
import { useCallback, useRef } from 'react';
import type { HostInstance, LayoutChangeEvent, ScrollViewInstance } from 'react-native';
import { requestFocus } from './focus';
import { useNav } from './nav';
import { useRemote } from './remote';

const MOVE_WAIT_MS = 120;
const MOVE_WINDOW_MS = 600;

/** `rows`: the rows on screen, top to bottom, each with the key of its first tile. */
export function useShelfPage(rows: { key: string; first: string }[]) {
  const tiles = useRef(new Map<string, HostInstance>());
  const page = useRef<ScrollViewInstance>(null);
  const rowsNow = useRef(rows);
  rowsNow.current = rows;
  const rowY = useRef(new Map<string, number>());
  const rowH = useRef(new Map<string, number>());
  const rowTile = useRef(new Map<string, string>());
  const pageH = useRef(0);
  const settledOn = useRef<string | null>(null);
  const last = useRef<{ row: string; id: string } | null>(null);
  const focusAt = useRef(0);
  const visits = useRef(0);
  const onScreen = useRef(false);
  const paused = useRef(false);

  const settle = (row: string, animated = true) => {
    const y = rowY.current.get(row);
    const h = rowH.current.get(row);
    if (y === undefined || h === undefined || !pageH.current) return;
    if (animated && settledOn.current === row) return;
    settledOn.current = row;
    page.current?.scrollTo({ y: Math.max(0, y + h / 2 - pageH.current / 2), animated });
  };
  const noteFocus = (row: string, id: string) => {
    last.current = { row, id };
    rowTile.current.set(row, id);
    focusAt.current = Date.now();
    settle(row);
  };
  /** The tile to land on in a row: the one used there last when it still exists, else its first. */
  const tileIn = (row: { key: string; first: string }) => {
    const id = rowTile.current.get(row.key);
    return (id ? tiles.current.get(`${row.key}:${id}`) : undefined) ?? tiles.current.get(`${row.key}:${row.first}`);
  };

  useFocusEffect(
    useCallback(() => {
      visits.current += 1;
      onScreen.current = true;
      // Coming back: focus on whatever opened the page or player (§9 "Where focus goes").
      if (visits.current > 1 && last.current) {
        const was = last.current;
        setTimeout(() => {
          const row = rowsNow.current.find((r) => r.key === was.row) ?? rowsNow.current[0];
          if (!row) return;
          requestFocus(tiles.current.get(`${was.row}:${was.id}`) ?? tileIn(row));
        }, 50);
      }
      return () => {
        onScreen.current = false;
      };
    }, []),
  );

  useRemote(({ key, held, released }) => {
    if ((key !== 'up' && key !== 'down') || (held && released) || !onScreen.current || paused.current) return;
    const pressedAt = Date.now();
    setTimeout(() => {
      if (focusAt.current >= pressedAt - MOVE_WINDOW_MS || !onScreen.current || paused.current) return;
      const list = rowsNow.current;
      const { navFocused, focusNav } = useNav.getState();
      const was = last.current;
      const at = navFocused || !was ? -1 : list.findIndex((r) => r.key === was.row);
      if (navFocused && key === 'up') return;
      if (!navFocused && at < 0 && was) return;
      const to = key === 'down' ? at + 1 : at - 1;
      if (to < 0) return focusNav?.();
      const row = list[to];
      if (!row) return;
      const tile = tileIn(row);
      if (!tile) return;
      settle(row.key, false);
      requestFocus(tile);
    }, MOVE_WAIT_MS);
  });

  return {
    tiles,
    noteFocus,
    /** The tile that had focus last. */
    last: () => last.current,
    /** While a menu is open over the page, the Up/Down safety net stays out of its way. */
    pause: (on: boolean) => {
      paused.current = on;
    },
    /** Put focus on a tile (after it has had time to appear), or on the first row's when `id` is missing. */
    focus: (row?: string, id?: string) => {
      setTimeout(() => {
        if (!onScreen.current || useNav.getState().navFocused) return;
        const first = rowsNow.current[0];
        requestFocus((row && id ? tiles.current.get(`${row}:${id}`) : undefined) ?? (first ? tileIn(first) : null));
      }, 120);
    },
    /** True until the page has been left once: the first landing puts focus on the first tile. */
    firstVisit: () => visits.current <= 1,
    /** Spread on the page's ScrollView. */
    pageProps: {
      ref: page,
      scrollEnabled: false,
      scrollsChildToFocus: false,
      showsVerticalScrollIndicator: false,
      onLayout: (e: LayoutChangeEvent) => {
        pageH.current = e.nativeEvent.layout.height;
      },
    },
    /** onLayout of the View around each row. */
    rowLayout: (key: string) => (e: LayoutChangeEvent) => {
      rowY.current.set(key, e.nativeEvent.layout.y);
      rowH.current.set(key, e.nativeEvent.layout.height);
    },
  };
}
