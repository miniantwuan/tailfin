import { useQuery } from '@tanstack/react-query';
import { router } from 'expo-router';
import { useState } from 'react';
import { RefreshControl, ScrollView, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { HorizontalRow } from '../../components/TileRow';
import { Button, Loading, Message, SectionHeader, TextButton } from '../../components/ui';
import { RecapCard } from '../../components/RecapCard';
import { MenuButton } from '../../components/AppMenu';
import { GoToDownloads } from '../../components/DownloadAction';
import { VideoTile } from '../../components/VideoTile';
import { video, type VideoItem } from '../../lib/jellyfin';
import { colors, space, type } from '../../lib/theme';
import { playVideo } from '../../lib/watch';
import { categoryRows, dailyShuffle } from '../../lib/categories';
import { useCategoryAssignments } from '../../lib/videoCategories';
import { type VideoMenuContext } from '../../lib/videoMenu';
import { upNextMenu, useUpNext } from '../../lib/useUpNext';
import { useSession } from '../../lib/session';

export { ErrorBoundary } from '../../components/ScreenError';

/** Watch tab (DESIGN.md "Watch"): Continue watching (with next episodes), Recently added, then genre rows. */
export default function Watch() {
  // One row for what to watch next (owner, 2026-12-25): half-watched things and next episodes together.
  const upNext = useUpNext();
  const recent = useQuery({ queryKey: ['video', 'recentlyAdded'], queryFn: () => video.recentlyAdded(20) });
  // Every movie and show (one request for a typical library), sorted into Twuanflix's categories.
  const catalog = useQuery({ queryKey: ['video', 'catalog'], queryFn: () => video.catalog(), staleTime: 30 * 60_000 });
  // Which categories each title is in comes from the Twuanflix server when there is one.
  const { assigned, ready: categoriesReady } = useCategoryAssignments();
  const rows = catalog.data && categoriesReady ? categoryRows(catalog.data, 6, 10, assigned) : [];
  const [refreshing, setRefreshing] = useState(false);
  const canRequest = Boolean(useSession((st) => st.session?.twuanflixUrl));

  const all = [...upNext.queries, recent, catalog];
  const refresh = async () => {
    setRefreshing(true);
    await Promise.all(all.map((q) => q.refetch()));
    setRefreshing(false);
  };

  // Category rows fill in when the catalog arrives.
  const loading = upNext.loading || recent.isLoading;
  // Without Recently added there's nothing to show reliably, so that alone counts as failing.
  const failed = recent.isError || all.every((q) => q.isError);
  const empty = !loading && !failed && !upNext.items.length && !recent.data?.length;

  return (
    <SafeAreaView edges={['top']} style={{ flex: 1, backgroundColor: colors.bg }}>
      <ScrollView
        contentContainerStyle={{ paddingBottom: space.xxl, flexGrow: 1 }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={colors.accent} />}
      >
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingHorizontal: space.lg, paddingTop: space.lg, paddingBottom: space.sm }}>
          <MenuButton side="video" />
          <Text style={type.title}>Watch</Text>
        </View>
        <RecapCard kind="video" />
        {loading && <Loading />}
        {failed && (
          <Message
            title="Couldn't load movies and TV"
            detail="Check your connection to Jellyfin and try again."
            action={
              <View style={{ alignItems: 'center', gap: space.md }}>
                <Button title="Try again" variant="secondary" loading={refreshing} onPress={refresh} />
                <GoToDownloads video />
              </View>
            }
          />
        )}
        {empty && (
          <Message
            icon="tv-outline"
            title="Nothing to watch yet"
            detail={canRequest ? 'Search for a movie or show and tap Request to add one.' : 'Movies and shows added to Jellyfin will appear here.'}
          />
        )}
        {!loading && (
          <>
            <Row title="Continue watching" items={upNext.items} shape="still" onPlay={(i) => playVideo(i)} menuFor={upNextMenu} />
            <Row title="Recently added" items={recent.data ?? []} />
            {rows.map(({ cat, items }) => (
              <Row
                key={cat.key}
                title={cat.name}
                // A fresh order each day, the same all day.
                items={dailyShuffle(items, cat.key).slice(0, 20)}
                action={<TextButton title="See all" onPress={() => router.push({ pathname: '/watch/category/[key]', params: { key: cat.key, name: cat.name } })} />}
              />
            ))}
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

function Row({
  title,
  items,
  shape = 'poster',
  action,
  onPlay,
  menuFor,
}: {
  title: string;
  items: VideoItem[];
  shape?: 'poster' | 'still';
  action?: React.ReactNode;
  onPlay?: (i: VideoItem) => void;
  /** Which menu a tile gets (a next episode can be removed from Next up). */
  menuFor?: (i: VideoItem) => VideoMenuContext | undefined;
}) {
  if (!items.length) return null;
  return (
    <View>
      <SectionHeader title={title} action={action} />
      <HorizontalRow data={items} keyExtractor={(i) => i.Id} renderItem={(i) => <VideoTile item={i} shape={shape} onPlay={onPlay ? () => onPlay(i) : undefined} menuContext={menuFor?.(i)} />} />
    </View>
  );
}
