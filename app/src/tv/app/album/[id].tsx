// An album on the TV (DESIGN.md §9 "Music"; the phone's album page): Play, Shuffle and Favorite at the
// left, the songs at the right. First landing: Play.
import { useQuery } from '@tanstack/react-query';
import { router, useLocalSearchParams } from 'expo-router';
import { FlatList, Text } from 'react-native';
import { Artwork, formatDuration } from '../../../components/ui';
import { imageUrl, JellyfinError, music } from '../../../lib/jellyfin';
import { toTrack } from '../../../lib/player';
import { useShuffling } from '../../../lib/shufflePlay';
import { space, tvType } from '../../../lib/theme';
import { TvButton } from '../../components/Focus';
import { MusicPage, PAGE_ART, TvFavoriteButton, usePageListPadding } from '../../components/MusicPage';
import { artPx } from '../../components/MusicTile';
import { TvLoading, TvMessage } from '../../components/States';
import { TvTrackRow } from '../../components/TvTrackRow';
import { playTracks, shuffleTracks } from '../../lib/music';

export default function TvAlbum() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const shuffling = useShuffling((st) => st.key === `album:${id}`);
  const album = useQuery({ queryKey: ['item', id], queryFn: () => music.item(id) });
  const tracksQ = useQuery({ queryKey: ['albumTracks', id], queryFn: () => music.albumTracks(id) });
  const listPadding = usePageListPadding();

  if (album.isLoading || tracksQ.isLoading) return <TvLoading />;
  if (album.error instanceof JellyfinError && album.error.status === 404) {
    return (
      <TvMessage title="Album not found" detail="It may have been removed from your library.">
        <TvButton title="Back" preferred onPress={() => router.back()} />
      </TvMessage>
    );
  }
  if (!album.data || tracksQ.isError) {
    return (
      <TvMessage title="Couldn't load this album" detail="Check your connection to Jellyfin and try again.">
        <TvButton
          title="Try again"
          preferred
          loading={album.isRefetching || tracksQ.isRefetching}
          onPress={() => {
            if (!album.data) void album.refetch();
            if (tracksQ.isError) void tracksQ.refetch();
          }}
        />
      </TvMessage>
    );
  }

  const a = album.data;
  const tracks = tracksQ.data?.Items ?? [];
  const playable = tracks.map(toTrack);
  const total = playable.reduce((s, t) => s + t.duration, 0);
  const multiDisc = new Set(tracks.map((t) => t.ParentIndexNumber ?? 1)).size > 1;
  const artistId = a.AlbumArtists?.[0]?.Id;

  return (
    <MusicPage
      art={<Artwork uri={imageUrl(a, artPx(PAGE_ART))} size={PAGE_ART} placeholderIcon="disc-outline" />}
      title={a.Name}
      lines={[a.AlbumArtist, [a.ProductionYear, `${tracks.length} ${tracks.length === 1 ? 'song' : 'songs'}`, formatDuration(total)].filter(Boolean).join(' · ')]}
      actions={
        <>
          {!playable.length ? <TvButton title="Back" icon="arrow-back" preferred onPress={() => router.back()} /> : null}
          <TvButton title="Play" icon="play" variant="primary" preferred={playable.length > 0} disabled={!playable.length} onPress={() => playTracks(playable, 0, a.Name)} />
          <TvButton title="Shuffle" icon="shuffle" loading={shuffling} disabled={!playable.length} onPress={() => shuffleTracks(playable, a.Name, `album:${id}`)} />
          <TvFavoriteButton itemId={id} isFavorite={a.UserData?.IsFavorite} />
          {artistId ? <TvButton title="Go to artist" icon="person-outline" onPress={() => router.push({ pathname: '/artist/[id]', params: { id: artistId } })} /> : null}
        </>
      }
    >
      <FlatList
        data={tracks}
        keyExtractor={(t) => t.Id}
        showsVerticalScrollIndicator={false}
        // Albums are short: draw every song, so focus never lands on a row that isn't there (§9).
        initialNumToRender={tracks.length}
        windowSize={21}
        removeClippedSubviews={false}
        contentContainerStyle={listPadding}
        ListEmptyComponent={<Text style={[tvType.body, { paddingHorizontal: space.md }]}>This album has no songs yet.</Text>}
        renderItem={({ item, index }) => {
          const showDisc = multiDisc && (index === 0 || tracks[index - 1].ParentIndexNumber !== item.ParentIndexNumber);
          return (
            <>
              {showDisc ? (
                <Text style={[tvType.label, { fontWeight: '700', paddingHorizontal: space.md, paddingTop: index ? space.lg : 0, paddingBottom: space.xs }]}>Disc {item.ParentIndexNumber ?? 1}</Text>
              ) : null}
              <TvTrackRow
                track={playable[index]}
                number={item.IndexNumber ?? index + 1}
                subtitle={playable[index].artist !== a.AlbumArtist ? playable[index].artist : null}
                onPress={() => playTracks(playable, index, a.Name)}
              />
            </>
          );
        }}
      />
    </MusicPage>
  );
}

export { TvScreenError as ErrorBoundary } from '../../components/TvScreenError';
