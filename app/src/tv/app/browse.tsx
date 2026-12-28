// "See all" on the TV (DESIGN.md §9; the phone's See all): one Watch category, or every movie and show,
// as a grid of posters with the phone's Movies/Shows and sort chips. First landing: the first poster.
import { useQuery } from '@tanstack/react-query';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useMemo, useRef, useState } from 'react';
import { ScrollView, Text, View, type HostInstance } from 'react-native';
import { categoriesFor } from '../../lib/categories';
import { video, type VideoItem } from '../../lib/jellyfin';
import { colors, space, tvSafe, tvType } from '../../lib/theme';
import { useCategoryAssignments } from '../../lib/videoCategories';
import { isKind, sortVideos, VIDEO_KINDS, VIDEO_LIST_SORTS, type VideoKind, type VideoListSort } from '../../lib/videoSort';
import { TvButton, TvChip } from '../components/Focus';
import { TvLoading, TvMessage } from '../components/States';
import { TvGrid } from '../components/TvGrid';
import { FocusGuide } from '../components/TvShelf';
import { VideoMenuPanel } from '../components/VideoMenuPanel';
import { handFocusBack, requestFocus } from '../lib/focus';
import { openTvVideo } from '../lib/routes';

export default function TvBrowse() {
  // `key`: a Watch category; without one, every movie and show.
  const { key, name, sort: startSort } = useLocalSearchParams<{ key?: string; name?: string; sort?: VideoListSort }>();
  const [sort, setSort] = useState<VideoListSort>(VIDEO_LIST_SORTS.some((s) => s.key === startSort) ? startSort! : 'name');
  const [kind, setKind] = useState<VideoKind>('all');
  const catalog = useQuery({ queryKey: ['video', 'catalog'], queryFn: () => video.catalog(), staleTime: 30 * 60_000 });
  const { assigned } = useCategoryAssignments();
  const items = useMemo(() => {
    const list = (catalog.data ?? []).filter((i) => isKind(i, kind) && (!key || categoriesFor(i, assigned).some((c) => c.key === key)));
    return sortVideos(list, sort, key ?? 'all');
  }, [catalog.data, key, sort, kind, assigned]);
  const [menu, setMenu] = useState<VideoItem | null>(null);

  // Where focus goes (§9): the first poster on landing; coming back, the poster that opened the page.
  const tiles = useRef(new Map<string, HostInstance>());
  const lastFocused = useRef<string | null>(null);
  // Once focus has landed (or a chip was used), no poster asks for it again: a new sort must not pull
  // focus off the chips.
  const landed = useRef(false);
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

  if (catalog.isLoading) return <TvLoading />;
  if (catalog.isError)
    return (
      <TvMessage title="Couldn't load these movies and shows" detail="Check your connection to Jellyfin and try again.">
        <TvButton title="Try again" preferred loading={catalog.isRefetching} onPress={() => catalog.refetch()} />
        <TvButton title="Back" onPress={() => router.back()} />
      </TvMessage>
    );

  const what = kind === 'movies' ? 'Movies' : kind === 'shows' ? 'Shows' : 'Movies and shows';
  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <TvGrid
        items={items}
        tileRefs={tiles}
        preferredId={landed.current ? undefined : items[0]?.Id}
        onTileFocus={(i) => {
          landed.current = true;
          lastFocused.current = i.Id;
        }}
        onSelect={openTvVideo}
        onHold={setMenu}
        header={
          <View style={{ paddingHorizontal: tvSafe.horizontal, paddingTop: tvSafe.vertical + space.lg, paddingBottom: space.sm }}>
            <Text style={tvType.title} numberOfLines={1} accessibilityRole="header">
              {key ? (name ?? '') : 'Movies and shows'}
            </Text>
            <FocusGuide autoFocus style={{ marginTop: space.lg }}>
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingVertical: space.xs }}>
                <View accessibilityRole="radiogroup" accessibilityLabel="Movies or shows" style={{ flexDirection: 'row', gap: space.sm }}>
                  {VIDEO_KINDS.map((k) => (
                    <TvChip key={k.key} label={k.label} radio active={kind === k.key} preferred={!items.length && !landed.current && k.key === kind} onPress={() => {
                        landed.current = true;
                        setKind(k.key);
                      }} />
                  ))}
                </View>
              </ScrollView>
            </FocusGuide>
            <FocusGuide autoFocus style={{ marginTop: space.sm }}>
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingVertical: space.xs }}>
                <View accessibilityRole="radiogroup" accessibilityLabel="Sort by" style={{ flexDirection: 'row', gap: space.sm }}>
                  {VIDEO_LIST_SORTS.map((s) => (
                    <TvChip key={s.key} label={s.label} radio active={sort === s.key} onPress={() => {
                        landed.current = true;
                        setSort(s.key);
                      }} />
                  ))}
                </View>
              </ScrollView>
            </FocusGuide>
          </View>
        }
        empty={
          <View style={{ height: 280 }}>
            <TvMessage
              icon={kind === 'shows' ? 'tv-outline' : 'film-outline'}
              title={kind === 'movies' ? 'No movies here yet' : kind === 'shows' ? 'No shows here yet' : 'Nothing here yet'}
              detail={key ? `${what} in this category will show up here.` : `${what} added to Jellyfin will show up here.`}
            />
          </View>
        }
      />
      {menu ? <VideoMenuPanel item={menu} anchor={menuOpener()} onClose={closeMenu} /> : null}
    </View>
  );
}

export { TvScreenError as ErrorBoundary } from '../components/TvScreenError';
