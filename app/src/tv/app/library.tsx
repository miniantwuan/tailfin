// Library on the TV (DESIGN.md §9 "Music"; the music side of the phone's Library tab): Albums, Artists,
// Genres, Playlists and Favorites, chosen with chips under the nav row. Movies and shows are in Watch.
// First landing: the first tile.
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { router } from 'expo-router';
import { createContext, useContext, useState, type ReactElement } from 'react';
import { FlatList, StyleSheet, Text, View } from 'react-native';
import { genreCovers } from '../../components/GenreCard';
import { Collage } from '../../components/MixCard';
import { GENRE_FAMILIES_KEY, loadGenreFamilies } from '../../lib/genreFamilies';
import { imageUrl, music, type AlbumSort, type Item } from '../../lib/jellyfin';
import { toTrack } from '../../lib/player';
import { useShuffling } from '../../lib/shufflePlay';
import { colors, space, tvSafe, tvType } from '../../lib/theme';
import { TvButton, TvChip } from '../components/Focus';
import { MusicGrid } from '../components/MusicGrid';
import { MusicNotice } from '../components/MusicNotice';
import { artPx, MusicTile } from '../components/MusicTile';
import { NavRow } from '../components/NavRow';
import { TvLoading, TvMessage } from '../components/States';
import { TileWrap } from '../components/TileWrap';
import { TvTrackRow } from '../components/TvTrackRow';
import { openMusicItem, playTracks, shuffleTracks } from '../lib/music';
import { useTopLevelBack } from '../lib/nav';
import { ReturnFocus } from '../lib/returnFocus';

type Tab = 'albums' | 'artists' | 'genres' | 'playlists' | 'favorites';
const TABS: { key: Tab; label: string }[] = [
  { key: 'albums', label: 'Albums' },
  { key: 'artists', label: 'Artists' },
  { key: 'genres', label: 'Genres' },
  { key: 'playlists', label: 'Playlists' },
  { key: 'favorites', label: 'Favorites' },
];
const SORTS: { key: AlbumSort; label: string }[] = [
  { key: 'name', label: 'A–Z' },
  { key: 'artist', label: 'Artist' },
  { key: 'year', label: 'Year' },
  { key: 'added', label: 'Recently added' },
  { key: 'random', label: 'Random' },
];
// The view last used, kept while the app runs (coming back from an album returns to the same chips).
let lastTab: Tab = 'albums';

export default function TvLibrary() {
  useTopLevelBack('library');
  const [tab, setTabState] = useState<Tab>(lastTab);
  // The first tile takes focus when Library opens (§9). After a chip is chosen focus stays on the chip, and a
  // first tile drawn again later (scrolling back up a long grid) never pulls focus to itself.
  const [landing, setLanding] = useState(true);
  const landed = () => landing && setLanding(false);
  const setTab = (t: Tab) => {
    lastTab = t;
    landed();
    setTabState(t);
  };
  return (
    <ReturnFocus>
    <Landing.Provider value={{ landing, landed }}>
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <NavRow current="library" />
      <View accessibilityRole="radiogroup" accessibilityLabel="Library view" style={styles.chips}>
        {TABS.map((t) => (
          <TvChip key={t.key} label={t.label} radio active={tab === t.key} onPress={() => setTab(t.key)} />
        ))}
      </View>
      {tab === 'albums' && <Albums />}
      {tab === 'artists' && <Artists />}
      {tab === 'genres' && <Genres />}
      {tab === 'playlists' && <Playlists />}
      {tab === 'favorites' && <Favorites />}
      <MusicNotice />
    </View>
    </Landing.Provider>
    </ReturnFocus>
  );
}

const Landing = createContext<{ landing: boolean; landed: () => void }>({ landing: false, landed: () => undefined });

/** Loading, a failure with Try again, or the empty words; under the chips, so they stay reachable. */
function gridState(q: { isLoading: boolean; isError: boolean; isRefetching: boolean; refetch: () => unknown }, failed: string, empty: ReactElement) {
  if (q.isLoading) return <TvLoading />;
  if (q.isError) {
    return (
      <TvMessage title={failed} detail="Check your connection to Jellyfin and try again.">
        <TvButton title="Try again" preferred loading={q.isRefetching} onPress={() => q.refetch()} />
      </TvMessage>
    );
  }
  return empty;
}

const PAGE = 60;
const nextPage = (last: { Items: Item[]; TotalRecordCount: number }, pages: { Items: Item[] }[]) => {
  const loaded = pages.reduce((n, p) => n + p.Items.length, 0);
  return loaded < last.TotalRecordCount ? loaded : undefined;
};

function Albums() {
  const { landing, landed } = useContext(Landing);
  const [sort, setSort] = useState<AlbumSort>('name');
  const q = useInfiniteQuery({
    queryKey: ['albums', sort],
    queryFn: ({ pageParam }) => music.albums({ start: pageParam, limit: PAGE, sort }),
    initialPageParam: 0,
    getNextPageParam: nextPage,
  });
  const albums = q.data?.pages.flatMap((p) => p.Items) ?? [];
  return (
    <MusicGrid
      items={albums}
      keyOf={(i) => i.Id}
      onEndReached={() => q.hasNextPage && !q.isFetchingNextPage && q.fetchNextPage()}
      header={
        <View accessibilityRole="radiogroup" accessibilityLabel="Sort by" style={[styles.chips, { paddingTop: 0, paddingBottom: space.sm }]}>
          {SORTS.map((s) => (
            <TvChip key={s.key} label={s.label} radio active={sort === s.key} onPress={() => {
                landed();
                setSort(s.key);
              }} />
          ))}
        </View>
      }
      empty={gridState(q, "Couldn't load your albums", <TvMessage icon="disc-outline" title="No albums yet" detail="Albums added to your Jellyfin music library show up here." />)}
      renderTile={(i, width, index) => (
        <MusicTile width={width} preferred={landing && index === 0} onFocus={landed} title={i.Name} subtitle={i.AlbumArtist} uri={imageUrl(i, artPx(width))} placeholderIcon="disc-outline" onPress={() => openMusicItem(i)} />
      )}
    />
  );
}

function Artists() {
  const { landing, landed } = useContext(Landing);
  const q = useInfiniteQuery({
    queryKey: ['artists'],
    queryFn: ({ pageParam }) => music.artists({ start: pageParam, limit: 100 }),
    initialPageParam: 0,
    getNextPageParam: nextPage,
  });
  const artists = q.data?.pages.flatMap((p) => p.Items) ?? [];
  return (
    <MusicGrid
      items={artists}
      keyOf={(i) => i.Id}
      onEndReached={() => q.hasNextPage && !q.isFetchingNextPage && q.fetchNextPage()}
      empty={gridState(q, "Couldn't load your artists", <TvMessage icon="person-outline" title="No artists yet" detail="Artists show up here once their music is in your Jellyfin library." />)}
      renderTile={(i, width, index) => (
        <MusicTile width={width} preferred={landing && index === 0} onFocus={landed} round title={i.Name} uri={imageUrl(i, artPx(width))} placeholderIcon="person-outline" onPress={() => openMusicItem(i)} />
      )}
    />
  );
}

function Genres() {
  const { landing, landed } = useContext(Landing);
  const q = useQuery({ queryKey: GENRE_FAMILIES_KEY, queryFn: loadGenreFamilies, staleTime: 30 * 60_000 });
  return (
    <MusicGrid
      items={q.data ?? []}
      keyOf={(g) => g.key}
      empty={gridState(q, "Couldn't load your genres", <TvMessage icon="musical-notes" title="No genres yet" detail="Genres show up here once at least 3 albums share one." />)}
      renderTile={(g, width, index) => (
        <MusicTile
          width={width}
          preferred={landing && index === 0} onFocus={landed}
          title={g.name}
          subtitle={`${g.albumCount} ${g.albumCount === 1 ? 'album' : 'albums'}`}
          art={<Collage covers={genreCovers(g, artPx(width / 2))} width={width} height={width} />}
          onPress={() => router.push({ pathname: '/genre/[id]', params: { id: g.key, name: g.name } })}
        />
      )}
    />
  );
}

function Playlists() {
  const { landing, landed } = useContext(Landing);
  const q = useQuery({ queryKey: ['playlists'], queryFn: music.playlists });
  return (
    <MusicGrid
      items={q.data?.Items ?? []}
      keyOf={(i) => i.Id}
      empty={gridState(q, "Couldn't load your playlists", <TvMessage icon="list" title="No playlists" detail="Make a playlist on your phone and it shows up here." />)}
      renderTile={(i, width, index) => (
        <MusicTile
          width={width}
          preferred={landing && index === 0} onFocus={landed}
          title={i.Name}
          subtitle={`${i.ChildCount ?? 0} ${i.ChildCount === 1 ? 'song' : 'songs'}`}
          uri={imageUrl(i, artPx(width))}
          placeholderIcon="list"
          onPress={() => openMusicItem(i)}
        />
      )}
    />
  );
}

function Favorites() {
  const { landing, landed } = useContext(Landing);
  const shuffling = useShuffling((st) => st.key === 'favorites');
  const tracksQ = useQuery({ queryKey: ['favorites', 'tracks'], queryFn: () => music.favoriteTracks() });
  const albumsQ = useQuery({ queryKey: ['favorites', 'albums'], queryFn: () => music.favoriteAlbums() });
  const artistsQ = useQuery({ queryKey: ['favorites', 'artists'], queryFn: () => music.favoriteArtists(60) });
  const queries = [tracksQ, albumsQ, artistsQ];
  const tracks = tracksQ.data?.Items.map(toTrack) ?? [];
  const albums = albumsQ.data?.Items ?? [];
  const artists = artistsQ.data?.Items ?? [];

  if (queries.every((q) => q.isLoading)) return <TvLoading />;
  if (queries.every((q) => q.isError)) {
    return (
      <TvMessage title="Couldn't load your favorites" detail="Check your connection to Jellyfin and try again.">
        <TvButton title="Try again" preferred loading={queries.some((q) => q.isRefetching)} onPress={() => queries.forEach((q) => q.refetch())} />
      </TvMessage>
    );
  }
  if (!tracks.length && !albums.length && !artists.length) {
    return <TvMessage icon="heart-outline" title="No favorites yet" detail="Choose Favorite on an artist or album, or on Now Playing, to keep things here." />;
  }
  const heading = (title: string) => (
    <Text style={[tvType.heading, { marginTop: space.lg }]} accessibilityRole="header">
      {title}
    </Text>
  );
  return (
    <FlatList
      data={tracks}
      keyExtractor={(t, i) => `${t.id}-${i}`}
      showsVerticalScrollIndicator={false}
      initialNumToRender={20}
      windowSize={21}
      removeClippedSubviews={false}
      contentContainerStyle={{ paddingHorizontal: tvSafe.horizontal - space.md, paddingBottom: tvSafe.vertical + space.xl }}
      ListHeaderComponent={
        <View style={{ paddingHorizontal: space.md }}>
          {artists.length ? (
            <>
              {heading('Artists')}
              <View style={{ marginHorizontal: -space.md }}>
                <TileWrap
                  columns={6}
                  full
                  items={artists}
                  keyOf={(i) => i.Id}
                  renderTile={(i, width) => (
                    <MusicTile width={width} preferred={landing && i.Id === artists[0].Id} onFocus={landed} round title={i.Name} uri={imageUrl(i, artPx(width))} placeholderIcon="person-outline" onPress={() => openMusicItem(i)} />
                  )}
                />
              </View>
            </>
          ) : null}
          {albums.length ? (
            <>
              {heading('Albums')}
              <View style={{ marginHorizontal: -space.md }}>
                <TileWrap
                  columns={6}
                  full
                  items={albums}
                  keyOf={(i) => i.Id}
                  renderTile={(i, width) => (
                    <MusicTile
                      width={width}
                      preferred={landing && !artists.length && i.Id === albums[0].Id}
                      onFocus={landed}
                      title={i.Name}
                      subtitle={i.AlbumArtist}
                      uri={imageUrl(i, artPx(width))}
                      placeholderIcon="disc-outline"
                      onPress={() => openMusicItem(i)}
                    />
                  )}
                />
              </View>
            </>
          ) : null}
          {tracks.length ? (
            <>
              {heading('Songs')}
              <View style={{ flexDirection: 'row', gap: space.md, marginTop: space.md, marginBottom: space.sm }}>
                <TvButton title="Play" icon="play" variant="primary" preferred={landing && !artists.length && !albums.length} onFocus={landed} onPress={() => playTracks(tracks, 0, 'Favorites')} />
                <TvButton title="Shuffle" icon="shuffle" loading={shuffling} onPress={() => shuffleTracks(tracks, 'Favorites', 'favorites')} />
              </View>
            </>
          ) : null}
        </View>
      }
      renderItem={({ item, index }) => <TvTrackRow track={item} onPress={() => playTracks(tracks, index, 'Favorites')} />}
    />
  );
}

const styles = StyleSheet.create({
  chips: { flexDirection: 'row', gap: space.sm, paddingHorizontal: tvSafe.horizontal, paddingTop: space.lg, paddingBottom: space.md },
});

export { TvScreenError as ErrorBoundary } from '../components/TvScreenError';
