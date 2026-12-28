// Watch on the TV (DESIGN.md §9; the phone's Watch tab, same data and order): Continue watching, Next up,
// Recently added, then Twuanflix's categories. (The TV opened here until music arrived; it now opens on Home.)
import { useQuery } from '@tanstack/react-query';
import { router, useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ScrollView, View, type HostInstance, type ScrollViewInstance } from 'react-native';
import { categoryRows, dailyShuffle } from '../../lib/categories';
import { video, type VideoItem } from '../../lib/jellyfin';
import { useSession } from '../../lib/session';
import { colors, space, tvSafe } from '../../lib/theme';
import { twuanflix, twuanflixConfigured } from '../../lib/twuanflix';
import { useCategoryAssignments } from '../../lib/videoCategories';
import { LAST_WATCHED_KEY, mergeUpNext, upNextNote } from '../lib/upNext';
import { NEXT_UP_HIDDEN_KEY, withoutHidden, type VideoMenuContext } from '../../lib/videoMenu';
import { resumeSeconds } from '../../lib/watch';
import { TvButton } from '../components/Focus';
import { NavRow } from '../components/NavRow';
import { TvLoading, TvMessage } from '../components/States';
import { SEE_ALL, TvShelf } from '../components/TvShelf';
import { VideoMenuPanel } from '../components/VideoMenuPanel';
import { handFocusBack, requestFocus } from '../lib/focus';
import { useNav, useTopLevelBack } from '../lib/nav';
import { useRemote } from '../lib/remote';
import { openTvVideo, playTv } from '../lib/routes';

interface Shelf {
  key: string;
  title: string;
  items: VideoItem[];
  shape: 'poster' | 'still';
  /** Select plays (Continue watching, Next up) instead of opening the page. */
  play: boolean;
  /** The hold menu's extra action for this row ("Hide next episode"). */
  menu?: VideoMenuContext;
  /** The same, per tile (the one Continue watching row holds both kinds). */
  menuFor?: (item: VideoItem) => VideoMenuContext;
  /** A short word on each picture ("Next episode"). */
  note?: (item: VideoItem) => string | undefined;
  /** Where "See all" at the end of the row goes (params of /browse). */
  seeAll?: { key?: string; name?: string; sort?: string };
}
/** The fixed rows, in order; category rows follow them. */
const SHELF_ORDER = ['resume', 'recent'];
// The Up/Down safety net: how long to wait for Android's own focus move, and how recent a focus change
// counts as that move (a tap is reported on release, up to a held key's delay after the move it made).
const MOVE_WAIT_MS = 120;
const MOVE_WINDOW_MS = 600;

export default function TvWatch() {
  useTopLevelBack('watch');
  // The same queries (and cache keys) as the phone's Watch tab.
  const resume = useQuery({ queryKey: ['video', 'resume'], queryFn: () => video.continueWatching(20) });
  const nextUp = useQuery({ queryKey: ['video', 'nextUp'], queryFn: () => video.nextUp(20) });
  const watched = useQuery({ queryKey: LAST_WATCHED_KEY, queryFn: () => video.lastWatchedEpisodes(100) });
  const hidden = useQuery({ queryKey: NEXT_UP_HIDDEN_KEY, queryFn: twuanflix.nextUpHidden, enabled: twuanflixConfigured(), retry: 0, staleTime: 5 * 60_000 });
  const recent = useQuery({ queryKey: ['video', 'recentlyAdded'], queryFn: () => video.recentlyAdded(20) });
  const catalog = useQuery({ queryKey: ['video', 'catalog'], queryFn: () => video.catalog(), staleTime: 30 * 60_000 });
  const { assigned, ready: categoriesReady } = useCategoryAssignments();
  const rows = catalog.data && categoriesReady ? categoryRows(catalog.data, 6, 10, assigned) : [];
  const canRequest = Boolean(useSession((st) => st.session?.twuanflixUrl));
  const [refreshing, setRefreshing] = useState(false);

  const all = [resume, nextUp, watched, recent, catalog];
  const refresh = async () => {
    setRefreshing(true);
    await Promise.all(all.map((q) => q.refetch()));
    setRefreshing(false);
  };

  const loading = resume.isLoading || nextUp.isLoading || watched.isLoading || recent.isLoading || (twuanflixConfigured() && hidden.isLoading);
  const failed = recent.isError || all.every((q) => q.isError);
  // One row for what to watch next, as on Home (lib/upNext; owner, 2026-12-25): half-watched things and
  // next episodes together, most recently watched first, one tile per show.
  const upNext = useMemo(
    () => (loading ? [] : mergeUpNext(resume.data ?? [], withoutHidden(nextUp.data ?? [], hidden.data), watched.data)),
    [loading, resume.data, nextUp.data, hidden.data, watched.data],
  );
  const empty = !loading && !failed && !upNext.length && !recent.data?.length;

  const shelves: Shelf[] = loading || failed
    ? []
    : [
        // A next episode's hold menu has "Hide next episode"; a half-watched one's has "Remove from Continue watching".
        { key: 'resume', title: 'Continue watching', items: upNext, shape: 'still' as const, play: true, note: upNextNote, menuFor: (i: VideoItem) => (resumeSeconds(i) > 0 ? undefined : ('nextUp' as const)) },
        // See all: every movie and show, newest first (the grid's chips narrow it to movies or shows).
        { key: 'recent', title: 'Recently added', items: recent.data ?? [], shape: 'poster' as const, play: false, seeAll: { sort: 'added' } },
        ...rows.map(({ cat, items }) => ({
          key: cat.key,
          title: cat.name,
          items: dailyShuffle(items, cat.key).slice(0, 20),
          shape: 'poster' as const,
          play: false,
          seeAll: { key: cat.key, name: cat.name },
        })),
      ].filter((s) => s.items.length);

  // Where focus goes (§9): first landing on the first tile of the first row; coming back, the tile that
  // opened the page or player. When that tile has gone (watched to the end, removed from Next up), the
  // next tile in its row, else the previous one, else the next row.
  const tiles = useRef(new Map<string, HostInstance>());
  const lastFocused = useRef<{ shelf: string; id: string; index: number } | null>(null);
  const firstKey = shelves[0] ? `${shelves[0].key}:${shelves[0].items[0].Id}` : undefined;
  const shelvesNow = useRef(shelves);
  shelvesNow.current = shelves;
  const landingKey = useCallback((): string | undefined => {
    const list = shelvesNow.current;
    const last = lastFocused.current;
    const first = list[0] ? `${list[0].key}:${list[0].items[0].Id}` : undefined;
    if (!last) return first;
    const at = list.findIndex((s) => s.key === last.shelf);
    if (at < 0) {
      // The whole row went with its last tile: the row that took its place, else the one above.
      const order = SHELF_ORDER.indexOf(last.shelf);
      const after = order < 0 ? undefined : list.find((s) => SHELF_ORDER.indexOf(s.key) > order || SHELF_ORDER.indexOf(s.key) < 0);
      const row = after ?? list[list.length - 1];
      return row ? `${row.key}:${row.items[0].Id}` : first;
    }
    const row = list[at];
    // Back from See all: its button again.
    if (last.id === SEE_ALL) return `${row.key}:${SEE_ALL}`;
    const still = row.items.find((i) => i.Id === last.id);
    const item = still ?? row.items[Math.min(last.index, row.items.length - 1)];
    return `${row.key}:${item.Id}`;
  }, []);
  const refocus = useCallback(() => {
    setTimeout(() => {
      const key = landingKey();
      requestFocus(key ? tiles.current.get(key) : null);
    }, 50);
  }, [landingKey]);
  const visits = useRef(0);
  const onScreen = useRef(false);
  useFocusEffect(
    useCallback(() => {
      visits.current += 1;
      onScreen.current = true;
      // After the screen is shown again (the tile may have moved row, e.g. Continue watching re-sorted).
      if (visits.current > 1 && lastFocused.current) refocus();
      return () => {
        onScreen.current = false;
      };
    }, [refocus]),
  );
  // The focused tile went away while this screen is showing: move focus on, so it's never lost (§9).
  const [menu, setMenu] = useState<{ item: VideoItem; context: VideoMenuContext } | null>(null);
  const tileIds = shelves.map((s) => `${s.key}:${s.items.map((i) => i.Id).join(',')}`).join('|');
  useEffect(() => {
    const last = lastFocused.current;
    if (!last || last.id === SEE_ALL || !onScreen.current || menu || useNav.getState().navFocused) return;
    if (!tiles.current.has(`${last.shelf}:${last.id}`) || !shelvesNow.current.some((s) => s.key === last.shelf && s.items.some((i) => i.Id === last.id))) refocus();
  }, [tileIds, menu, refocus]);
  // Safety net for Up and Down (owner's Shield, 2026-12-05 build: Down from Next up reached nothing, so
  // Recently added and the categories were never seen). Android normally moves focus between rows itself;
  // when a press leaves focus where it was, the screen moves it: to the next or previous row (the tile
  // used there last, else its first), scrolled into view; Up from the first row goes to the nav.
  const focusAt = useRef(0);
  const rowTile = useRef(new Map<string, string>());
  const rowY = useRef(new Map<string, number>());
  const page = useRef<ScrollViewInstance>(null);
  // The page scrolls itself (§9): the row that has focus glides to the middle of the screen, so its title
  // always shows and part of the rows above and below stays in view. Left to Android, Up scrolled only
  // far enough to show the tile, with the row's title hidden under the top bar (owner's Shield, 2026-12-19).
  // Android's own scrolling is off on this ScrollView (scrollEnabled, scrollsChildToFocus): both ran on
  // every move before, a jump or short slide from Android and then this glide, which made the slide uneven.
  // With it off Android only moves focus, and no longer scrolls a step without moving it.
  const rowH = useRef(new Map<string, number>());
  const settledOn = useRef<string | null>(null);
  const pageH = useRef(0);
  const settle = (shelf: string, animated = true) => {
    const y = rowY.current.get(shelf);
    const h = rowH.current.get(shelf);
    if (y === undefined || h === undefined || !pageH.current) return;
    // Moving along a row doesn't start the glide again.
    if (animated && settledOn.current === shelf) return;
    settledOn.current = shelf;
    page.current?.scrollTo({ y: Math.max(0, y + h / 2 - pageH.current / 2), animated });
  };
  const noteFocus = (shelf: string, id: string, index: number) => {
    lastFocused.current = { shelf, id, index };
    rowTile.current.set(shelf, id);
    focusAt.current = Date.now();
    settle(shelf);
  };
  const menuOpen = useRef(false);
  menuOpen.current = Boolean(menu);
  useRemote(({ key, held, released }) => {
    if ((key !== 'up' && key !== 'down') || (held && released) || !onScreen.current || menuOpen.current) return;
    // Give Android's own move time to arrive; if focus changed, there's nothing to do.
    const pressedAt = Date.now();
    setTimeout(() => {
      if (focusAt.current >= pressedAt - MOVE_WINDOW_MS || !onScreen.current || menuOpen.current) return;
      const list = shelvesNow.current;
      const { navFocused, focusNav } = useNav.getState();
      const last = lastFocused.current;
      const at = navFocused || !last ? -1 : list.findIndex((s) => s.key === last.shelf);
      if (navFocused && key === 'up') return;
      if (!navFocused && at < 0 && last) return;
      const to = key === 'down' ? at + 1 : at - 1;
      if (to < 0) return focusNav?.();
      const row = list[to];
      if (!row?.items.length) return;
      const id = rowTile.current.get(row.key);
      const tile = tiles.current.get(`${row.key}:${id && (id === SEE_ALL || row.items.some((i) => i.Id === id)) ? id : row.items[0].Id}`);
      if (!tile) return;
      // Brought on screen first (a tile off screen can't take focus); its focus then glides it into place.
      settle(row.key, false);
      requestFocus(tile);
    }, MOVE_WAIT_MS);
  });

  const menuOpener = useCallback(() => {
      const key = landingKey();
      return key ? tiles.current.get(key) : null;
    }, [landingKey]);
  const closeMenu = useCallback(() => handFocusBack(menuOpener, () => setMenu(null)), [menuOpener]);

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <NavRow current="watch" />
      {loading ? (
        <TvLoading />
      ) : failed ? (
        <TvMessage title="Couldn't load movies and TV" detail="Check your connection to Jellyfin and try again.">
          <TvButton title="Try again" preferred loading={refreshing} onPress={refresh} />
        </TvMessage>
      ) : empty ? (
        <TvMessage
          icon="tv-outline"
          title="Nothing to watch yet"
          detail={canRequest ? 'Search for a movie or show on your phone and tap Request to add one.' : 'Movies and shows added to Jellyfin will appear here.'}
        />
      ) : (
        <ScrollView ref={page} scrollEnabled={false} scrollsChildToFocus={false} onLayout={(e) => (pageH.current = e.nativeEvent.layout.height)} contentContainerStyle={{ paddingBottom: tvSafe.vertical + space.xl }} showsVerticalScrollIndicator={false}>
          {shelves.map((s) => (
            <View key={s.key} onLayout={(e) => {
              rowY.current.set(s.key, e.nativeEvent.layout.y);
              rowH.current.set(s.key, e.nativeEvent.layout.height);
            }}>
            <TvShelf
              rowKey={s.key}
              title={s.title}
              items={s.items}
              shape={s.shape}
              tileRefs={tiles}
              preferredId={visits.current <= 1 ? firstKey : undefined}
              onTileFocus={(_, i) => noteFocus(s.key, i.Id, s.items.findIndex((x) => x.Id === i.Id))}
              onSelect={(i) => (s.play ? playTv(i) : openTvVideo(i))}
              onHold={(_, i) => setMenu({ item: i, context: s.menuFor ? s.menuFor(i) : s.menu })}
              note={s.note}
              onSeeAllFocus={() => noteFocus(s.key, SEE_ALL, s.items.length)}
              seeAll={s.seeAll ? () => router.push({ pathname: '/browse', params: s.seeAll }) : undefined}
              hint={(i) => (s.play ? (resumeSeconds(i) > 0 ? 'Resumes playing' : 'Starts playing') : undefined)}
            />
            </View>
          ))}
        </ScrollView>
      )}
      {menu ? <VideoMenuPanel item={menu.item} context={menu.context} anchor={menuOpener()} onClose={closeMenu} /> : null}
    </View>
  );
}

export { TvScreenError as ErrorBoundary } from '../components/TvScreenError';
