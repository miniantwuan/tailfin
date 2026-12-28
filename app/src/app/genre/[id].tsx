import { useQuery } from '@tanstack/react-query';
import { Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Alert, FlatList, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { MediaTile } from '../../components/MediaTile';
import { Collage } from '../../components/MixCard';
import { genreCovers } from '../../components/GenreCard';
import { TileRow } from '../../components/TileRow';
import { Button, Loading, Message, SectionHeader } from '../../components/ui';
import { music } from '../../lib/jellyfin';
import { GENRE_FAMILIES_KEY, loadGenreFamilies } from '../../lib/genreFamilies';
import { player, toTrack } from '../../lib/player';
import { notForMixes } from '../../lib/shuffle';
import { shufflePlay, useShuffling } from '../../lib/shufflePlay';
import { withoutDisliked } from '../../lib/taste';
import { colors, space, type } from '../../lib/theme';

export { ErrorBoundary } from '../../components/ScreenError';

/** A music genre (DESIGN.md "Music genres"): Play radio, Shuffle, top artists, albums. */
export default function Genre() {
  const { id, name } = useLocalSearchParams<{ id: string; name?: string }>();
  const { width } = useWindowDimensions();
  const columns = width > 1000 ? 6 : width > 600 ? 4 : 2;
  const tile = (width - space.lg * 2 - space.md * (columns - 1)) / columns;
  // `id` is a family key ("metal"); its albums and artists come from the families list (cached from
  // Library), where every album belongs to one family.
  const families = useQuery({ queryKey: GENRE_FAMILIES_KEY, queryFn: loadGenreFamilies, staleTime: 30 * 60_000 });
  const info = families.data?.find((g) => g.key === id);
  const albumIds = info?.albums.map((a) => a.Id) ?? [];
  const ids = albumIds;
  const radioBusy = useShuffling((st) => st.key === `genre:${id}`);
  const [shuffling, setShuffling] = useState(false);
  // Set before the ~150-song fetch, so the button shows loading at once; shufflePlay's busy key only
  // takes over once the songs are in (DESIGN.md §4, action feedback).
  const [starting, setStarting] = useState(false);
  const radioLoading = starting || radioBusy;
  const title = name ?? info?.name ?? 'Genre';

  const songs = async () => {
    // Genre ids too, so songs in disc subfolders ("CD1/") of multi-disc albums are included.
    const r = await music.songsFromAlbums(albumIds, 150, info?.genreIds ?? []);
    // Interludes and live recordings make sense inside their album, not in a genre radio.
    // Disliked songs and artists stay out of genre radio and shuffle too (Your music taste).
    return withoutDisliked(r.Items.map(toTrack).filter((t) => !notForMixes(t)));
  };
  const playRadio = async () => {
    if (starting) return;
    setStarting(true);
    try {
      const tracks = await songs();
      if (!tracks.length) return Alert.alert('No songs yet', 'Nothing in this genre can play right now.');
      await shufflePlay(tracks, `${title} radio`, `genre:${id}`);
    } catch {
      Alert.alert("Couldn't start radio", 'Check your connection to Jellyfin and try again.');
    } finally {
      setStarting(false);
    }
  };
  const shuffle = async () => {
    setShuffling(true);
    try {
      const tracks = await songs();
      if (!tracks.length) return Alert.alert('No songs yet', 'Nothing in this genre can play right now.');
      player.play(tracks, 0, { shuffle: true, source: title });
    } catch {
      Alert.alert("Couldn't shuffle", 'Check your connection to Jellyfin and try again.');
    } finally {
      setShuffling(false);
    }
  };

  const items = info?.albums ?? [];
  const meta = info ? `${info.albumCount} ${info.albumCount === 1 ? 'album' : 'albums'} · ${info.artistCount} ${info.artistCount === 1 ? 'artist' : 'artists'}` : undefined;

  return (
    <>
      <Stack.Screen options={{ title: '' }} />
      <FlatList
        style={{ backgroundColor: colors.bg }}
        key={columns}
        data={items}
        numColumns={columns}
        keyExtractor={(a) => a.Id}
        columnWrapperStyle={{ gap: space.md, paddingHorizontal: space.lg }}
        contentContainerStyle={{ gap: space.lg, paddingBottom: space.xxl }}
        ListHeaderComponent={
          <View>
            <View style={styles.header}>
              {/* Like album, playlist and mix pages: centered art, title, meta, then the Play/Shuffle pair. */}
              <Collage covers={info ? genreCovers(info, 480) : []} width={240} height={240} />
              <Text style={[type.title, styles.center, { marginTop: space.lg }]} accessibilityRole="header">
                {title}
              </Text>
              {meta ? <Text style={[type.label, styles.center, { marginTop: space.xs }]}>{meta}</Text> : null}
              <View style={styles.actions}>
                <Button title="Play radio" icon="radio" loading={radioLoading} disabled={shuffling || !ids.length} onPress={playRadio} style={{ flex: 1 }} />
                <Button title="Shuffle" icon="shuffle" variant="secondary" loading={shuffling} disabled={radioLoading || !ids.length} onPress={shuffle} style={{ flex: 1 }} />
              </View>
            </View>
            {!!info?.artists.length && (
              <>
                <SectionHeader title="Top artists" />
                <TileRow items={info.artists.slice(0, 20)} size={96} />
              </>
            )}
            {items.length > 0 && <SectionHeader title="Albums" />}
          </View>
        }
        renderItem={({ item }) => <MediaTile item={item} size={tile} />}
        ListEmptyComponent={
          families.isLoading ? (
            <Loading />
          ) : families.isError ? (
            <Message
              title="Couldn't load this genre"
              detail="Check your connection to Jellyfin and try again."
              action={<Button title="Try again" variant="secondary" loading={families.isRefetching} onPress={() => families.refetch()} />}
            />
          ) : (
            <Message icon="musical-notes" title="No albums in this genre yet" detail="Albums tagged with this genre will show up here." />
          )
        }
      />
    </>
  );
}

const styles = StyleSheet.create({
  header: { alignItems: 'center', paddingHorizontal: space.lg, paddingTop: space.lg },
  center: { textAlign: 'center' },
  actions: { flexDirection: 'row', gap: space.md, marginTop: space.lg, alignSelf: 'stretch' },
});
