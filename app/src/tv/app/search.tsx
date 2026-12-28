// Search on the TV (DESIGN.md §9 "Layout"; TV plan Phase 1b): movies and shows in the library, by title.
// Select on the box opens Android TV's keyboard (with voice on most remotes); results show as you type,
// from the list of titles the Watch screen already loaded, so there's nothing to wait for.
// First landing: the search box.
import { useQuery } from '@tanstack/react-query';
import { useFocusEffect } from 'expo-router';
import { useCallback, useMemo, useRef, useState } from 'react';
import { View, type HostInstance } from 'react-native';
import { video, type VideoItem } from '../../lib/jellyfin';
import { useSession } from '../../lib/session';
import { colors, space, tvSafe } from '../../lib/theme';
import { searchVideos } from '../../lib/videoSearch';
import { TvButton } from '../components/Focus';
import { NavRow } from '../components/NavRow';
import { TvLoading, TvMessage } from '../components/States';
import { TvGrid } from '../components/TvGrid';
import { TvTextField } from '../components/TvTextField';
import { VideoMenuPanel } from '../components/VideoMenuPanel';
import { handFocusBack, requestFocus } from '../lib/focus';
import { useTopLevelBack } from '../lib/nav';
import { openTvVideo } from '../lib/routes';

export default function TvSearch() {
  useTopLevelBack('search');
  const [text, setText] = useState('');
  const q = text.trim();
  const catalog = useQuery({ queryKey: ['video', 'catalog'], queryFn: () => video.catalog(), staleTime: 30 * 60_000 });
  const results = useMemo(() => (catalog.data ? searchVideos(catalog.data, q) : []), [catalog.data, q]);
  const canRequest = Boolean(useSession((st) => st.session?.twuanflixUrl));
  const [menu, setMenu] = useState<VideoItem | null>(null);

  // Coming back from a page, or closing the menu: the poster that opened it.
  const tiles = useRef(new Map<string, HostInstance>());
  const lastFocused = useRef<string | null>(null);
  const visits = useRef(0);
  const refocus = useCallback(() => {
    const id = lastFocused.current;
    setTimeout(() => requestFocus(id ? tiles.current.get(id) : null), 50);
  }, []);
  useFocusEffect(
    useCallback(() => {
      visits.current += 1;
      if (visits.current > 1) refocus();
    }, [refocus]),
  );
  const menuOpener = useCallback(() => (lastFocused.current ? tiles.current.get(lastFocused.current) : null), []);
  const closeMenu = useCallback(() => handFocusBack(menuOpener, () => setMenu(null)), [menuOpener]);

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <NavRow current="search" />
      <TvGrid
        items={results}
        tileRefs={tiles}
        onTileFocus={(i) => (lastFocused.current = i.Id)}
        onSelect={openTvVideo}
        onHold={setMenu}
        header={
          <View style={{ paddingHorizontal: tvSafe.horizontal, paddingTop: space.xl, paddingBottom: space.md, maxWidth: 560 + tvSafe.horizontal * 2 }}>
            <TvTextField
              label="Search movies and shows"
              hideLabel
              placeholder="Search movies and shows"
              value={text}
              onChangeText={(t) => {
                setText(t);
                // New results: coming back lands on what's opened next, not a poster from the last search.
                lastFocused.current = null;
              }}
              preferred={visits.current <= 1}
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="search"
            />
          </View>
        }
        empty={
          <View style={{ height: 300 }}>
            {!q ? (
              <TvMessage icon="search" title="Find a movie or show" detail="Press Select on the search box, then type a title." />
            ) : catalog.isLoading ? (
              <TvLoading />
            ) : catalog.isError ? (
              <TvMessage title="Couldn't search right now" detail="Check your connection to Jellyfin and try again.">
                <TvButton title="Try again" loading={catalog.isRefetching} onPress={() => catalog.refetch()} />
              </TvMessage>
            ) : (
              <TvMessage
                icon="search"
                title="No results"
                detail={`No movies or shows found for “${q}”.${canRequest ? ' To add one, search on your phone and tap Request.' : ''}`}
              />
            )}
          </View>
        }
      />
      {menu ? <VideoMenuPanel item={menu} anchor={menuOpener()} onClose={closeMenu} /> : null}
    </View>
  );
}

export { TvScreenError as ErrorBoundary } from '../components/TvScreenError';
