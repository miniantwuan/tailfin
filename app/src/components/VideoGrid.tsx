import { useInfiniteQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { FlatList, ScrollView, useWindowDimensions, View } from 'react-native';
import { video, type VideoSort } from '../lib/jellyfin';
import { useSession } from '../lib/session';
import { space } from '../lib/theme';
import { Button, Chip, Loading, Message } from './ui';
import { VideoTile } from './VideoTile';

const SORTS: { key: VideoSort; label: string }[] = [
  { key: 'name', label: 'A–Z' },
  { key: 'added', label: 'Recently added' },
  { key: 'year', label: 'Year' },
  { key: 'random', label: 'Random' },
];
const PAGE = 60;

/** A whole movies or TV library as a poster grid with sort chips (Library's Movies & TV chips). */
export function VideoGrid({ libraryId: id, shows }: { libraryId: string; shows: boolean }) {
  const [sort, setSort] = useState<VideoSort>('name');
  const canRequest = Boolean(useSession((st) => st.session?.twuanflixUrl));
  const { width } = useWindowDimensions();
  const columns = width > 1000 ? 7 : width > 600 ? 5 : 3;
  const tile = (width - space.lg * 2 - space.md * (columns - 1)) / columns;
  const q = useInfiniteQuery({
    queryKey: ['video', 'library', id, sort],
    queryFn: ({ pageParam }) => (shows ? video.series : video.movies)(id, { sort, startIndex: pageParam, limit: PAGE }),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => {
      const loaded = pages.reduce((n, p) => n + p.Items.length, 0);
      return loaded < (last.TotalRecordCount ?? 0) ? loaded : undefined;
    },
  });
  const items = q.data?.pages.flatMap((p) => p.Items) ?? [];
  return (
      <FlatList
        key={columns}
        data={items}
        numColumns={columns}
        keyExtractor={(i) => i.Id}
        ListHeaderComponent={
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={{ marginHorizontal: -space.lg }}
            contentContainerStyle={{ gap: space.sm, paddingHorizontal: space.lg, paddingBottom: space.md }}
          >
            <View accessibilityRole="radiogroup" accessibilityLabel="Sort by" style={{ flexDirection: 'row', gap: space.sm }}>
              {SORTS.map((s) => (
                <Chip key={s.key} label={s.label} radio active={sort === s.key} onPress={() => setSort(s.key)} />
              ))}
            </View>
          </ScrollView>
        }
        ListEmptyComponent={
          q.isLoading ? (
            <Loading />
          ) : q.isError ? (
            <Message
              title={shows ? "Couldn't load your shows" : "Couldn't load your movies"}
              detail="Check your connection to Jellyfin and try again."
              action={<Button title="Try again" variant="secondary" loading={q.isRefetching} onPress={() => q.refetch()} />}
            />
          ) : (
            <Message
              icon={shows ? 'tv-outline' : 'film-outline'}
              title={shows ? 'No shows yet' : 'No movies yet'}
              detail={
                !canRequest
                  ? `${shows ? 'Shows' : 'Movies'} added to Jellyfin will appear here.`
                  : shows
                    ? 'Search for a show and tap Request.'
                    : 'Search for a movie and tap Request.'
              }
            />
          )
        }
        columnWrapperStyle={{ gap: space.md }}
        contentContainerStyle={{ padding: space.lg, gap: space.lg }}
        renderItem={({ item }) => <VideoTile item={item} width={tile} />}
        onEndReached={() => q.hasNextPage && !q.isFetchingNextPage && q.fetchNextPage()}
        onEndReachedThreshold={0.5}
        ListFooterComponent={q.isFetchingNextPage ? <Loading /> : <View style={{ height: space.xxl }} />}
      />
  );
}
