import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { Alert, FlatList, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View, type ScrollViewInstance } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { MenuButton } from '../../components/AppMenu';
import { MediaTile, openItem } from '../../components/MediaTile';
import { TileRow } from '../../components/TileRow';
import { TrackRow } from '../../components/TrackRow';
import { Artwork, Button, Chip, Loading, Message, SectionHeader, TextButton, Segmented } from '../../components/ui';
import { GoToDownloads } from '../../components/DownloadAction';
import { formatBytes, removeAllDownloads, totalBytes, useCanDownload, useDownloads } from '../../lib/downloads';
import { imageUrl, music, video, type AlbumSort, type Item } from '../../lib/jellyfin';
import { VideoGrid } from '../../components/VideoGrid';
import { VideoTile } from '../../components/VideoTile';
import { VideoDownloadsList } from '../../components/VideoDownloadsList';
import { useVideoDownloads } from '../../lib/videoDownloads';
import { useSettings } from '../../lib/settings';
import { GENRE_FAMILIES_KEY, loadGenreFamilies } from '../../lib/genreFamilies';
import { GenreCard } from '../../components/GenreCard';
import { player, toTrack } from '../../lib/player';
import { shufflePlay, useShuffling } from '../../lib/shufflePlay';
import { colors, space, type } from '../../lib/theme';

type Tab = 'albums' | 'artists' | 'genres' | 'playlists' | 'favorites' | 'downloads' | 'videoFavorites' | 'videoDownloads' | `video:${string}`;
type Side = 'music' | 'video';
const MUSIC_TABS: { key: Tab; label: string }[] = [
  { key: 'albums', label: 'Albums' },
  { key: 'artists', label: 'Artists' },
  { key: 'genres', label: 'Genres' },
  { key: 'playlists', label: 'Playlists' },
  { key: 'favorites', label: 'Favorites' },
  { key: 'downloads', label: 'Downloads' },
];
const sideOf = (t: Tab): Side => (t === 'videoFavorites' || t === 'videoDownloads' || t.startsWith('video:') ? 'video' : 'music');

/**
 * Library (DESIGN.md "Home and Library"): a Music | Movies & TV switch, then only that side's views,
 * so movies and shows are two taps away at most. Remembers the side.
 */
export default function Library() {
  const params = useLocalSearchParams<{ tab?: string }>();
  const side = useSettings((st) => st.librarySide);
  const setSide = (s: Side) => useSettings.getState().set({ librarySide: s });
  // The view chosen on each side, so switching back returns to it.
  const [picked, setPicked] = useState<Record<Side, Tab | undefined>>({ music: 'albums', video: undefined });
  // Downloads only for accounts that may download, or when songs are already on the phone.
  const canDl = useCanDownload();
  const hasDownloads = useDownloads((st) => Object.keys(st.songs).length > 0);
  const hasVideoDownloads = useVideoDownloads((st) => Object.keys(st.downloads).length > 0);
  // Like Music's: for accounts that may download, or when videos are already on the phone (also offline).
  const videoDownloadsTab = canDl || hasVideoDownloads ? [{ key: 'videoDownloads' as Tab, label: 'Downloads' }] : [];
  const videoLibs = useQuery({ queryKey: ['video', 'libraries'], queryFn: () => video.libraries() });
  const videoTabs = (videoLibs.data ?? []).map((l) => ({ key: `video:${l.Id}` as Tab, label: l.Name, shows: l.CollectionType === 'tvshows', id: l.Id }));
  // The switch shows unless the libraries loaded and there really are none (it stays while loading
  // or after a failure, so the Movies & TV side can say what's happening).
  const hasVideo = videoTabs.length > 0;
  const showSwitch = hasVideo || videoLibs.isLoading || videoLibs.isError || hasVideoDownloads;
  const shownSide: Side = side === 'video' && showSwitch ? 'video' : 'music';
  const tabs: { key: Tab; label: string }[] =
    shownSide === 'video'
      ? hasVideo
        ? [...videoTabs, { key: 'videoFavorites', label: 'Favorites' }, ...videoDownloadsTab]
        : // Libraries unreachable (no connection): the downloads on the phone still open.
          videoLibs.isError && hasVideoDownloads
          ? videoDownloadsTab
          : []
      : MUSIC_TABS.filter((t) => t.key !== 'downloads' || canDl || hasDownloads);
  const tab: Tab | undefined = picked[shownSide] && tabs.some((t) => t.key === picked[shownSide]) ? picked[shownSide]! : tabs[0]?.key;
  const videoTab = videoTabs.find((t) => t.key === tab);
  const choose = (t: Tab) => setPicked((p) => ({ ...p, [sideOf(t)]: t }));

  // Links like "Go to Downloads" open a specific view, switching the side too.
  useEffect(() => {
    if (!params.tab) return;
    const t = params.tab as Tab;
    if (MUSIC_TABS.some((m) => m.key === t) || t === 'videoFavorites' || t === 'videoDownloads' || t.startsWith('video:')) {
      setSide(sideOf(t));
      choose(t);
    }
  }, [params.tab]);
  const clearLink = () => params.tab && router.setParams({ tab: undefined });

  // Keep the active chip on screen (Favorites and Downloads sit past the edge on a phone), when
  // the screen opens, a link picks a view, or the side changes.
  const chipsRef = useRef<ScrollViewInstance>(null);
  const chipBox = useRef<Record<string, { x: number; width: number }>>({});
  const chipView = useRef({ offset: 0, width: 0 });
  const scrollToChip = (animated: boolean) => {
    const box = tab ? chipBox.current[tab] : undefined;
    const { offset, width } = chipView.current;
    if (!box || !width) return;
    // Only move when the chip is (partly) off screen, so tapping a visible chip doesn't jump the row.
    if (box.x - space.lg < offset) chipsRef.current?.scrollTo({ x: Math.max(0, box.x - space.lg), animated });
    else if (box.x + box.width + space.lg > offset + width) chipsRef.current?.scrollTo({ x: box.x + box.width + space.lg - width, animated });
  };
  useEffect(() => scrollToChip(true), [tab]);

  return (
    <SafeAreaView edges={['top']} style={{ flex: 1, backgroundColor: colors.bg }}>
      <View style={styles.titleRow}>
        <MenuButton side={shownSide} />
        <Text style={type.title}>Library</Text>
      </View>
      {showSwitch && (
        <View style={styles.sides}>
          <Segmented
            label="Library section"
            options={[
              { key: 'music', label: 'Music' },
              { key: 'video', label: 'Movies & TV' },
            ]}
            value={shownSide}
            onChange={(v) => {
              setSide(v);
              clearLink();
            }}
          />
        </View>
      )}
      {/* Switching views: one line that scrolls sideways (DESIGN.md §2, Chip). */}
      <ScrollView
        ref={chipsRef}
        horizontal
        showsHorizontalScrollIndicator={false}
        style={{ flexGrow: 0, flexShrink: 0 }}
        contentContainerStyle={styles.tabs}
        onLayout={(e) => {
          chipView.current.width = e.nativeEvent.layout.width;
          scrollToChip(false);
        }}
        onScroll={(e) => {
          chipView.current.offset = e.nativeEvent.contentOffset.x;
        }}
        scrollEventThrottle={32}
      >
        {tabs.map((t) => (
          <View
            key={t.key}
            onLayout={(e) => {
              const { x, width } = e.nativeEvent.layout;
              chipBox.current[t.key] = { x, width };
              // The first layout after mount (or after the chips change): bring the active one into view.
              if (t.key === tab) scrollToChip(false);
            }}
          >
            <Chip
              label={t.label}
              active={tab === t.key}
              onPress={() => {
                choose(t.key);
                // Clear a tab from a link ("Go to Downloads"), so the same link works again next time.
                clearLink();
              }}
            />
          </View>
        ))}
      </ScrollView>
      {tab === 'albums' && <Albums />}
      {tab === 'artists' && <Artists />}
      {tab === 'genres' && <Genres />}
      {tab === 'playlists' && <Playlists />}
      {tab === 'favorites' && <Favorites />}
      {tab === 'downloads' && <Downloads />}
      {tab === 'videoFavorites' && <VideoFavorites />}
      {tab === 'videoDownloads' && <VideoDownloadsList />}
      {videoTab && <VideoGrid key={videoTab.id} libraryId={videoTab.id} shows={videoTab.shows} />}
      {shownSide === 'video' && !hasVideo && videoLibs.isLoading && tab !== 'videoDownloads' && <Loading />}
      {shownSide === 'video' && !hasVideo && videoLibs.isError && tab !== 'videoDownloads' && (
        <Message
          title="Couldn't load your movies and shows"
          detail="Check your connection to Jellyfin and try again."
          action={<Button title="Try again" variant="secondary" loading={videoLibs.isRefetching} onPress={() => videoLibs.refetch()} />}
        />
      )}
    </SafeAreaView>
  );
}

/** Favorite movies and shows as a poster grid. */
function VideoFavorites() {
  const { width } = useWindowDimensions();
  const columns = width > 1000 ? 7 : width > 600 ? 5 : 3;
  const tile = (width - space.lg * 2 - space.md * (columns - 1)) / columns;
  const q = useQuery({ queryKey: ['video', 'favorites'], queryFn: () => video.favorites(200) });
  return (
    <FlatList
      key={columns}
      data={q.data ?? []}
      numColumns={columns}
      keyExtractor={(i) => i.Id}
      columnWrapperStyle={{ gap: space.md }}
      contentContainerStyle={{ padding: space.lg, gap: space.lg }}
      renderItem={({ item }) => <VideoTile item={item} width={tile} />}
      ListEmptyComponent={
        q.isLoading ? (
          <Loading />
        ) : q.isError ? (
          <Message
            title="Couldn't load your favorites"
            detail="Check your connection to Jellyfin and try again."
            action={<Button title="Try again" variant="secondary" loading={q.isRefetching} onPress={() => q.refetch()} />}
          />
        ) : (
          <Message icon="heart-outline" title="No favorite movies or shows yet" detail="Tap Favorite on a movie or show to keep it here." />
        )
      }
    />
  );
}

const SORTS: { key: AlbumSort; label: string }[] = [
  { key: 'name', label: 'A–Z' },
  { key: 'artist', label: 'Artist' },
  { key: 'year', label: 'Year' },
  { key: 'added', label: 'Recently added' },
  { key: 'random', label: 'Random' },
];
const PAGE = 60;

function Albums() {
  const [sort, setSort] = useState<AlbumSort>('name');
  const { width } = useWindowDimensions();
  const columns = width > 1000 ? 6 : width > 600 ? 4 : 2;
  const tile = (width - space.lg * 2 - space.md * (columns - 1)) / columns;

  const q = useInfiniteQuery({
    queryKey: ['albums', sort],
    queryFn: ({ pageParam }) => music.albums({ start: pageParam, limit: PAGE, sort }),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => {
      const loaded = pages.reduce((n, p) => n + p.Items.length, 0);
      return loaded < last.TotalRecordCount ? loaded : undefined;
    },
  });
  const albums = q.data?.pages.flatMap((p) => p.Items) ?? [];

  return (
    <FlatList
      key={columns}
      data={albums}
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
            title="Couldn't load your albums"
            detail="Check your connection to Jellyfin and try again."
            action={
              <View style={{ alignItems: 'center', gap: space.md }}>
                <Button title="Try again" variant="secondary" loading={q.isRefetching} onPress={() => q.refetch()} />
                <GoToDownloads />
              </View>
            }
          />
        ) : (
          <Message icon="disc-outline" title="No albums yet" detail="Albums added to your Jellyfin music library show up here." />
        )
      }
      columnWrapperStyle={{ gap: space.md }}
      contentContainerStyle={{ padding: space.lg, gap: space.lg }}
      renderItem={({ item }) => <MediaTile item={item} size={tile} />}
      onEndReached={() => q.hasNextPage && !q.isFetchingNextPage && q.fetchNextPage()}
      onEndReachedThreshold={0.5}
    />
  );
}

function Genres() {
  const { width } = useWindowDimensions();
  const columns = width > 1000 ? 4 : width > 600 ? 3 : 2;
  const card = (width - space.lg * 2 - space.md * (columns - 1)) / columns;
  // One pass over every album (a few requests), so it's kept for an hour.
  const q = useQuery({ queryKey: GENRE_FAMILIES_KEY, queryFn: loadGenreFamilies, staleTime: 30 * 60_000 });
  return (
    <FlatList
      key={columns}
      data={q.data ?? []}
      numColumns={columns}
      keyExtractor={(g) => g.key}
      columnWrapperStyle={{ gap: space.md }}
      contentContainerStyle={{ padding: space.lg, gap: space.md }}
      renderItem={({ item }) => <GenreCard genre={item} width={card} />}
      ListEmptyComponent={
        q.isLoading ? (
          <Loading />
        ) : q.isError ? (
          <Message
            title="Couldn't load your genres"
            detail="Check your connection to Jellyfin and try again."
            action={
              <View style={{ alignItems: 'center', gap: space.md }}>
                <Button title="Try again" variant="secondary" loading={q.isRefetching} onPress={() => q.refetch()} />
                <GoToDownloads />
              </View>
            }
          />
        ) : (
          <Message icon="musical-notes" title="No genres yet" detail="Genres show up here once at least 3 albums share one." />
        )
      }
    />
  );
}

function Artists() {
  const q = useInfiniteQuery({
    queryKey: ['artists'],
    queryFn: ({ pageParam }) => music.artists({ start: pageParam, limit: 100 }),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => {
      const loaded = pages.reduce((n, p) => n + p.Items.length, 0);
      return loaded < last.TotalRecordCount ? loaded : undefined;
    },
  });
  const artists = q.data?.pages.flatMap((p) => p.Items) ?? [];
  return (
    <FlatList
      data={artists}
      keyExtractor={(i) => i.Id}
      ListEmptyComponent={
        q.isLoading ? (
          <Loading />
        ) : q.isError ? (
          <Message
            title="Couldn't load your artists"
            detail="Check your connection to Jellyfin and try again."
            action={
              <View style={{ alignItems: 'center', gap: space.md }}>
                <Button title="Try again" variant="secondary" loading={q.isRefetching} onPress={() => q.refetch()} />
                <GoToDownloads />
              </View>
            }
          />
        ) : (
          <Message icon="person-outline" title="No artists yet" detail="Artists show up here once their music is in your Jellyfin library." />
        )
      }
      renderItem={({ item }) => <ListRow item={item} round />}
      onEndReached={() => q.hasNextPage && !q.isFetchingNextPage && q.fetchNextPage()}
      onEndReachedThreshold={0.5}
    />
  );
}

function Playlists() {
  const q = useQuery({ queryKey: ['playlists'], queryFn: music.playlists });
  if (q.isLoading) return <Loading />;
  if (q.isError && !q.data) {
    return (
      <Message
        title="Couldn't load your playlists"
        detail="Check your connection to Jellyfin and try again."
        action={
          <View style={{ alignItems: 'center', gap: space.md }}>
            <Button title="Try again" variant="secondary" loading={q.isRefetching} onPress={() => q.refetch()} />
            <GoToDownloads />
          </View>
        }
      />
    );
  }
  return (
    <FlatList
      data={q.data?.Items ?? []}
      keyExtractor={(i) => i.Id}
      ListEmptyComponent={<Message icon="list" title="No playlists" detail="Long-press any song and choose “Add to playlist” to start one." />}
      renderItem={({ item }) => <ListRow item={item} subtitle={`${item.ChildCount ?? 0} ${item.ChildCount === 1 ? 'song' : 'songs'}`} />}
    />
  );
}

function Favorites() {
  const shuffling = useShuffling((st) => st.key === 'favorites');
  const tracksQ = useQuery({ queryKey: ['favorites', 'tracks'], queryFn: () => music.favoriteTracks() });
  const albumsQ = useQuery({ queryKey: ['favorites', 'albums'], queryFn: () => music.favoriteAlbums() });
  const artistsQ = useQuery({ queryKey: ['favorites', 'artists'], queryFn: () => music.favoriteArtists(60) });
  const queries = [tracksQ, albumsQ, artistsQ];
  const tracks = tracksQ.data?.Items.map(toTrack) ?? [];
  const albums = albumsQ.data?.Items ?? [];
  const artists = artistsQ.data?.Items ?? [];

  if (queries.every((q) => q.isLoading)) return <Loading />;
  if (queries.every((q) => q.isError)) {
    return (
      <Message
        title="Couldn't load your favorites"
        detail="Check your connection to Jellyfin and try again."
        action={<Button title="Try again" variant="secondary" onPress={() => queries.forEach((q) => q.refetch())} />}
      />
    );
  }

  return (
    <FlatList
      data={tracks}
      keyExtractor={(t, i) => `${t.id}-${i}`}
      ListHeaderComponent={
        <>
          {artists.length > 0 && (
            <>
              <SectionHeader title="Artists" />
              <TileRow items={artists} size={130} />
            </>
          )}
          {albums.length > 0 && (
            <>
              <SectionHeader title="Albums" />
              <TileRow items={albums} size={130} />
            </>
          )}
          {tracks.length > 0 && (
            <>
              <SectionHeader title="Songs" />
              <View style={{ flexDirection: 'row', gap: space.md, paddingHorizontal: space.lg, paddingBottom: space.md }}>
                <Button title="Play" disabled={shuffling} icon="play" onPress={() => player.play(tracks, 0, { source: 'Favorites' })} style={{ flex: 1 }} />
                <Button title="Shuffle" icon="shuffle" variant="secondary" loading={shuffling} onPress={() => shufflePlay(tracks, 'Favorites', 'favorites')} style={{ flex: 1 }} />
              </View>
            </>
          )}
        </>
      }
      ListEmptyComponent={
        artists.length || albums.length ? undefined : (
          <Message
            icon="heart-outline"
            title="No favorites yet"
            detail="Tap Favorite on an artist or album page, or the heart on the player, to keep things here."
          />
        )
      }
      renderItem={({ item, index }) => <TrackRow track={item} onPress={() => player.play(tracks, index, { source: 'Favorites' })} />}
      ListFooterComponent={<View style={{ height: space.xxl }} />}
    />
  );
}

/** Songs saved on this phone; reads only the phone's own list, so it works with no connection. */
function Downloads() {
  const songs = useDownloads((st) => st.songs);
  const shuffling = useShuffling((st) => st.key === 'downloads');
  const tracks = Object.values(songs)
    .map((s) => s.track)
    .sort(
      (a, b) =>
        a.artist.localeCompare(b.artist) ||
        (a.album ?? '').localeCompare(b.album ?? '') ||
        (a.disc ?? 1) - (b.disc ?? 1) ||
        (a.trackNumber ?? 0) - (b.trackNumber ?? 0) ||
        a.name.localeCompare(b.name),
    );
  const confirmRemoveAll = () =>
    Alert.alert('Remove all downloads?', "Your songs stay in your library; they'll stream again when you play them.", [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Remove all', style: 'destructive', onPress: removeAllDownloads },
    ]);

  if (!tracks.length) {
    return <Message icon="arrow-down-circle-outline" title="No downloads yet" detail="Tap Download on an album or playlist to play it without a connection." />;
  }
  return (
    <FlatList
      data={tracks}
      keyExtractor={(t) => t.id}
      ListHeaderComponent={
        <View style={{ paddingHorizontal: space.lg, paddingBottom: space.md, gap: space.md }}>
          <Text style={type.label}>{`${tracks.length} ${tracks.length === 1 ? 'song' : 'songs'} · ${formatBytes(totalBytes(songs))} on this phone`}</Text>
          <View style={{ flexDirection: 'row', gap: space.md }}>
            <Button title="Play" icon="play" disabled={shuffling} onPress={() => player.play(tracks, 0, { source: 'Downloads' })} style={{ flex: 1 }} />
            <Button title="Shuffle" icon="shuffle" variant="secondary" loading={shuffling} onPress={() => shufflePlay(tracks, 'Downloads', 'downloads')} style={{ flex: 1 }} />
          </View>
        </View>
      }
      renderItem={({ item, index }) => (
        <TrackRow
          track={item}
          hideDownloadMark
          subtitle={[item.artist, item.album].filter(Boolean).join(' · ')}
          onPress={() => player.play(tracks, index, { source: 'Downloads' })}
        />
      )}
      ListFooterComponent={
        <View style={{ alignItems: 'center', paddingVertical: space.xl }}>
          <TextButton title="Remove all downloads" danger onPress={confirmRemoveAll} />
        </View>
      }
    />
  );
}

function ListRow({ item, subtitle, round }: { item: Item; subtitle?: string; round?: boolean }) {
  return (
    <Pressable onPress={() => openItem(item)} style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.surface }]}>
      <Artwork uri={imageUrl(item, 120)} size={52} rounded={round} />
      <View style={{ flex: 1 }}>
        <Text style={type.rowTitle} numberOfLines={1}>{item.Name}</Text>
        {subtitle && <Text style={type.label}>{subtitle}</Text>}
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingHorizontal: space.lg, paddingTop: space.lg },
  sides: { paddingHorizontal: space.lg, paddingTop: space.md },
  tabs: { flexDirection: 'row', gap: space.sm, paddingHorizontal: space.lg, paddingVertical: space.md },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.sm },
});

// If this screen crashes, show a fallback here instead of losing the whole app.
export { ErrorBoundary } from '../../components/ScreenError';
