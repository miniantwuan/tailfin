import { useQuery } from '@tanstack/react-query';
import { useLocalSearchParams } from 'expo-router';
import { FlatList, StyleSheet, Text, View } from 'react-native';
import { TrackRow } from '../../components/TrackRow';
import { Artwork, Button, formatDuration, Loading, Message } from '../../components/ui';
import { DownloadAction, GoToDownloads } from '../../components/DownloadAction';
import { useCanDownload } from '../../lib/downloads';
import { imageUrl, JellyfinError, music } from '../../lib/jellyfin';
import { player, toTrack } from '../../lib/player';
import { shufflePlay, useShuffling } from '../../lib/shufflePlay';
import { readableColumn, space, type } from '../../lib/theme';

export default function Playlist() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const canDl = useCanDownload();
  const shuffling = useShuffling((st) => st.key === `playlist:${id}`);
  const playlist = useQuery({ queryKey: ['item', id], queryFn: () => music.item(id) });
  const tracksQ = useQuery({ queryKey: ['playlistTracks', id], queryFn: () => music.playlistTracks(id) });

  if (playlist.isLoading || tracksQ.isLoading) return <Loading />;
  // "Not found" only when Jellyfin really says so; any other failure offers Try again (DESIGN.md §4).
  if (playlist.error instanceof JellyfinError && playlist.error.status === 404) {
    return <Message title="Playlist not found" detail="It may have been deleted." />;
  }
  if (!playlist.data || tracksQ.isError) {
    const retry = () => {
      if (!playlist.data) playlist.refetch();
      if (tracksQ.isError) tracksQ.refetch();
    };
    return (
      <Message
        title="Couldn't load this playlist"
        detail="Check your connection to Jellyfin and try again."
        action={
          <View style={{ alignItems: 'center', gap: space.md }}>
            <Button title="Try again" variant="secondary" loading={playlist.isRefetching || tracksQ.isRefetching} onPress={retry} />
            <GoToDownloads />
          </View>
        }
      />
    );
  }
  const tracks = tracksQ.data?.Items.map(toTrack) ?? [];
  const total = tracks.reduce((s, t) => s + t.duration, 0);

  return (
    <FlatList
      // Wide screens: the header and songs keep to the readable column (DESIGN.md §3).
      contentContainerStyle={readableColumn}
      data={tracks}
      keyExtractor={(t, i) => `${t.id}-${i}`}
      ListHeaderComponent={
        <View style={styles.header}>
          <Artwork uri={imageUrl(playlist.data, 500)} size={200} />
          <Text style={[type.title, { marginTop: space.lg, textAlign: 'center' }]}>{playlist.data.Name}</Text>
          <Text style={[type.label, { marginTop: space.xs }]}>{`${tracks.length} ${tracks.length === 1 ? 'song' : 'songs'} · ${formatDuration(total)}`}</Text>
          <View style={styles.actions}>
            <Button title="Play" icon="play" onPress={() => player.play(tracks, 0, { source: `Playlist: ${playlist.data!.Name}` })} disabled={shuffling || !tracks.length} style={{ flex: 1 }} />
            <Button title="Shuffle" icon="shuffle" variant="secondary" loading={shuffling} disabled={!tracks.length} onPress={() => shufflePlay(tracks, `Playlist: ${playlist.data!.Name}`, `playlist:${id}`)} style={{ flex: 1 }} />
          </View>
          {/* Only the download for now (same layout as the album page's row); no empty row without it. */}
          {canDl && tracks.length > 0 && (
            <View style={styles.secondary}>
              <DownloadAction tracks={tracks} groupKey={`playlist:${id}`} />
            </View>
          )}
        </View>
      }
      ListEmptyComponent={<Message icon="list" title="This playlist is empty" detail="Long-press any song and choose “Add to playlist” to add it here." />}
      renderItem={({ item, index }) => <TrackRow track={item} onPress={() => player.play(tracks, index, { source: `Playlist: ${playlist.data!.Name}` })} />}
      ListFooterComponent={<View style={{ height: space.xxl }} />}
    />
  );
}

const styles = StyleSheet.create({
  header: { alignItems: 'center', padding: space.lg },
  actions: { flexDirection: 'row', gap: space.md, marginTop: space.lg, alignSelf: 'stretch' },
  secondary: { flexDirection: 'row', justifyContent: 'center', alignSelf: 'stretch', gap: space.sm, marginTop: space.lg },
});

// If this screen crashes, show a fallback here instead of losing the whole app.
export { ErrorBoundary } from '../../components/ScreenError';
