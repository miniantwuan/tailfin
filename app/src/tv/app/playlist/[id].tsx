// A playlist on the TV (DESIGN.md §9 "Music"; the phone's playlist page). First landing: Play.
import { useQuery } from '@tanstack/react-query';
import { router, useLocalSearchParams } from 'expo-router';
import { FlatList, Text } from 'react-native';
import { Artwork, formatDuration } from '../../../components/ui';
import { imageUrl, JellyfinError, music } from '../../../lib/jellyfin';
import { toTrack } from '../../../lib/player';
import { useShuffling } from '../../../lib/shufflePlay';
import { space, tvType } from '../../../lib/theme';
import { TvButton } from '../../components/Focus';
import { MusicPage, PAGE_ART, usePageListPadding } from '../../components/MusicPage';
import { artPx } from '../../components/MusicTile';
import { TvLoading, TvMessage } from '../../components/States';
import { TvTrackRow } from '../../components/TvTrackRow';
import { playTracks, shuffleTracks } from '../../lib/music';

export default function TvPlaylist() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const shuffling = useShuffling((st) => st.key === `playlist:${id}`);
  const playlist = useQuery({ queryKey: ['item', id], queryFn: () => music.item(id) });
  const tracksQ = useQuery({ queryKey: ['playlistTracks', id], queryFn: () => music.playlistTracks(id) });
  const listPadding = usePageListPadding();

  if (playlist.isLoading || tracksQ.isLoading) return <TvLoading />;
  if (playlist.error instanceof JellyfinError && playlist.error.status === 404) {
    return (
      <TvMessage title="Playlist not found" detail="It may have been deleted.">
        <TvButton title="Back" preferred onPress={() => router.back()} />
      </TvMessage>
    );
  }
  if (!playlist.data || tracksQ.isError) {
    return (
      <TvMessage title="Couldn't load this playlist" detail="Check your connection to Jellyfin and try again.">
        <TvButton
          title="Try again"
          preferred
          loading={playlist.isRefetching || tracksQ.isRefetching}
          onPress={() => {
            if (!playlist.data) void playlist.refetch();
            if (tracksQ.isError) void tracksQ.refetch();
          }}
        />
      </TvMessage>
    );
  }
  const tracks = tracksQ.data?.Items.map(toTrack) ?? [];
  const total = tracks.reduce((s, t) => s + t.duration, 0);
  const source = `Playlist: ${playlist.data.Name}`;

  return (
    <MusicPage
      art={<Artwork uri={imageUrl(playlist.data, artPx(PAGE_ART))} size={PAGE_ART} placeholderIcon="list" />}
      title={playlist.data.Name}
      lines={[`${tracks.length} ${tracks.length === 1 ? 'song' : 'songs'} · ${formatDuration(total)}`]}
      actions={
        <>
          {!tracks.length ? <TvButton title="Back" icon="arrow-back" preferred onPress={() => router.back()} /> : null}
          <TvButton title="Play" icon="play" variant="primary" preferred={tracks.length > 0} disabled={!tracks.length} onPress={() => playTracks(tracks, 0, source)} />
          <TvButton title="Shuffle" icon="shuffle" loading={shuffling} disabled={!tracks.length} onPress={() => shuffleTracks(tracks, source, `playlist:${id}`)} />
        </>
      }
    >
      <FlatList
        data={tracks}
        keyExtractor={(t, i) => `${t.id}-${i}`}
        showsVerticalScrollIndicator={false}
        initialNumToRender={30}
        windowSize={21}
        removeClippedSubviews={false}
        contentContainerStyle={listPadding}
        ListEmptyComponent={<Text style={[tvType.body, { paddingHorizontal: space.md }]}>This playlist is empty. Add songs to it on your phone.</Text>}
        renderItem={({ item, index }) => <TvTrackRow track={item} onPress={() => playTracks(tracks, index, source)} />}
      />
    </MusicPage>
  );
}

export { TvScreenError as ErrorBoundary } from '../../components/TvScreenError';
