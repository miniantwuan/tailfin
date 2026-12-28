import { useQuery } from '@tanstack/react-query';
import { router, useLocalSearchParams } from 'expo-router';
import { FlatList, StyleSheet, Text, View } from 'react-native';
import { TrackRow } from '../../components/TrackRow';
import { FavoriteAction } from '../../components/FavoriteAction';
import { RadioAction } from '../../components/RadioAction';
import { Artwork, Button, formatDuration, LabeledIcon, Loading, Message } from '../../components/ui';
import { DownloadAction, GoToDownloads } from '../../components/DownloadAction';
import { imageUrl, JellyfinError, music } from '../../lib/jellyfin';
import { player, toTrack } from '../../lib/player';
import { shufflePlay, useShuffling } from '../../lib/shufflePlay';
import { colors, readableColumn, space, type } from '../../lib/theme';

export default function Album() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const shuffling = useShuffling((st) => st.key === `album:${id}`);
  const album = useQuery({ queryKey: ['item', id], queryFn: () => music.item(id) });
  const tracksQ = useQuery({ queryKey: ['albumTracks', id], queryFn: () => music.albumTracks(id) });

  if (album.isLoading || tracksQ.isLoading) return <Loading />;
  // "Not found" only when Jellyfin really says so; any other failure offers Try again (DESIGN.md §4).
  if (album.error instanceof JellyfinError && album.error.status === 404) {
    return <Message title="Album not found" detail="It may have been removed from your library." />;
  }
  if (!album.data || tracksQ.isError) {
    const retry = () => {
      if (!album.data) album.refetch();
      if (tracksQ.isError) tracksQ.refetch();
    };
    return (
      <Message
        title="Couldn't load this album"
        detail="Check your connection to Jellyfin and try again."
        action={
          <View style={{ alignItems: 'center', gap: space.md }}>
            <Button title="Try again" variant="secondary" loading={album.isRefetching || tracksQ.isRefetching} onPress={retry} />
            <GoToDownloads />
          </View>
        }
      />
    );
  }

  const a = album.data;
  const tracks = tracksQ.data?.Items ?? [];
  const playable = tracks.map(toTrack);
  const total = playable.reduce((s, t) => s + t.duration, 0);
  const multiDisc = new Set(tracks.map((t) => t.ParentIndexNumber ?? 1)).size > 1;
  const artistId = a.AlbumArtists?.[0]?.Id;

  return (
    <FlatList
      // Wide screens: the header and songs keep to the readable column (DESIGN.md §3).
      contentContainerStyle={readableColumn}
      data={tracks}
      keyExtractor={(t) => t.Id}
      ListHeaderComponent={
        <View style={styles.header}>
          <Artwork uri={imageUrl(a, 600)} size={240} />
          <Text style={[type.title, { textAlign: 'center', marginTop: space.lg }]}>{a.Name}</Text>
          <Text
            style={[type.body, { color: colors.accent, marginTop: space.xs }]}
            onPress={artistId ? () => router.push(`/artist/${artistId}`) : undefined}
          >
            {a.AlbumArtist}
          </Text>
          <Text style={[type.label, { marginTop: space.xs, textAlign: 'center' }]}>
            {[a.ProductionYear, a.Genres?.slice(0, 2).join(', '), `${tracks.length} ${tracks.length === 1 ? 'song' : 'songs'}`, formatDuration(total)].filter(Boolean).join(' · ')}
          </Text>
          <View style={styles.actions}>
            <Button title="Play" disabled={shuffling} icon="play" onPress={() => player.play(playable, 0, { source: a.Name })} style={{ flex: 1 }} />
            <Button title="Shuffle" icon="shuffle" variant="secondary" loading={shuffling} onPress={() => shufflePlay(playable, a.Name, `album:${id}`)} style={{ flex: 1 }} />
          </View>
          <View style={styles.secondary}>
            <FavoriteAction itemId={id} isFavorite={a.UserData?.IsFavorite} />
            <LabeledIcon icon="list" label="Add to queue" onPress={() => player.addToQueue(playable)} />
            <DownloadAction tracks={playable} groupKey={`album:${id}`} />
            <RadioAction itemId={id} name={a.Name} />
          </View>
        </View>
      }
      renderItem={({ item, index }) => {
        const showDisc = multiDisc && (index === 0 || tracks[index - 1].ParentIndexNumber !== item.ParentIndexNumber);
        return (
          <>
            {showDisc && <Text style={styles.disc}>Disc {item.ParentIndexNumber ?? 1}</Text>}
            <TrackRow
              track={playable[index]}
              number={item.IndexNumber ?? index + 1}
              subtitle={playable[index].artist !== a.AlbumArtist ? playable[index].artist : null}
              onPress={() => player.play(playable, index, { source: a.Name })}
            />
          </>
        );
      }}
      ListFooterComponent={<View style={{ height: space.xxl }} />}
    />
  );
}

const styles = StyleSheet.create({
  header: { alignItems: 'center', padding: space.lg },
  actions: { flexDirection: 'row', gap: space.md, marginTop: space.lg, alignSelf: 'stretch' },
  secondary: { flexDirection: 'row', justifyContent: 'center', alignSelf: 'stretch', gap: space.sm, marginTop: space.lg },
  disc: { ...type.label, fontWeight: '700', paddingHorizontal: space.lg, paddingTop: space.lg, paddingBottom: space.xs },
});

// If this screen crashes, show a fallback here instead of losing the whole app.
export { ErrorBoundary } from '../../components/ScreenError';
