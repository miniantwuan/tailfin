import { useQuery } from '@tanstack/react-query';
import { Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Alert, ScrollView, StyleSheet, Text, View } from 'react-native';
import { GoToDownloads } from '../../components/DownloadAction';
import { TileRow } from '../../components/TileRow';
import { TrackRow } from '../../components/TrackRow';
import { FavoriteAction } from '../../components/FavoriteAction';
import { MoreAlbumsAction } from '../../components/MoreAlbumsAction';
import { RadioAction } from '../../components/RadioAction';
import { Artwork, Button, IconButton, Loading, Message, SectionHeader } from '../../components/ui';
import { openArtistMenu } from '../../components/ArtistMenu';
import { useArtistChoice } from '../../lib/taste';
import { imageUrl, JellyfinError, music } from '../../lib/jellyfin';
import { player, toTrack } from '../../lib/player';
import { shufflePlay } from '../../lib/shufflePlay';
import { useSession } from '../../lib/session';
import { colors, space, type } from '../../lib/theme';

export default function Artist() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const [bioOpen, setBioOpen] = useState(false);
  const [starting, setStarting] = useState<'play' | 'shuffle' | null>(null);
  // Only offered with a Twuanflix server (requests go through it).
  const canRequestMusic = useSession((s) => Boolean(s.session?.twuanflixUrl));
  const artist = useQuery({ queryKey: ['item', id], queryFn: () => music.item(id) });
  const albums = useQuery({ queryKey: ['artistAlbums', id], queryFn: () => music.artistAlbums(id) });
  const appearsOn = useQuery({ queryKey: ['artistAppearsOn', id], queryFn: () => music.artistAppearsOn(id) });
  const top = useQuery({ queryKey: ['artistTop', id], queryFn: () => music.artistTopTracks(id) });
  // Your music taste (needs the Twuanflix server): the ••• sheet and the "Disliked" line.
  const taste = useArtistChoice(canRequestMusic && artist.data ? { id, name: artist.data.Name } : undefined);

  if (artist.isLoading) return <Loading />;
  // "Not found" only when Jellyfin really says so; any other failure offers Try again (DESIGN.md §4).
  if (artist.error instanceof JellyfinError && artist.error.status === 404) {
    return <Message title="Artist not found" detail="They may have been removed from your library." />;
  }
  if (!artist.data) {
    return (
      <Message
        title="Couldn't load this artist"
        detail="Check your connection to Jellyfin and try again."
        action={
          <View style={{ alignItems: 'center', gap: space.md }}>
            <Button title="Try again" variant="secondary" loading={artist.isRefetching} onPress={() => artist.refetch()} />
            <GoToDownloads />
          </View>
        }
      />
    );
  }
  const a = artist.data;
  const sections = [albums, appearsOn, top];
  // Each section hides when empty; if every one failed, say so once instead of showing a bare page.
  const sectionsFailed = sections.every((q) => q.isError);
  const topTracks = top.data?.Items.map(toTrack) ?? [];
  const ownAlbumIds = new Set(albums.data?.Items.map((x) => x.Id));
  const features = appearsOn.data?.Items.filter((x) => !ownAlbumIds.has(x.Id)) ?? [];

  // Fetches every song first, so both buttons show loading (DESIGN.md §4).
  const playAll = async (shuffle: boolean) => {
    setStarting(shuffle ? 'shuffle' : 'play');
    try {
      const res = await music.artistAllTracks(id);
      if (shuffle) await shufflePlay(res.Items.map(toTrack), a.Name);
      else player.play(res.Items.map(toTrack), 0, { source: a.Name });
    } catch {
      Alert.alert("Couldn't start playback", 'Check your connection to Jellyfin and try again.');
    } finally {
      setStarting(null);
    }
  };

  return (
    <ScrollView>
      {canRequestMusic && (
        <Stack.Screen
          options={{
            headerRight: () => (
              <IconButton name="ellipsis-horizontal" label="More options" onPress={() => openArtistMenu({ id, name: a.Name, imageUrl: imageUrl(a, 200) })} />
            ),
          }}
        />
      )}
      <View style={styles.header}>
        <Artwork uri={imageUrl(a, 500)} size={200} rounded />
        <Text style={[type.title, { marginTop: space.lg, textAlign: 'center' }]}>{a.Name}</Text>
        {a.Genres?.length ? <Text style={[type.label, { marginTop: space.xs, textAlign: 'center' }]}>{a.Genres.slice(0, 3).join(' · ')}</Text> : null}
        {/* Disliked, but the page's Play and Shuffle work as always (DESIGN.md "Dislike shortcuts"). */}
        {taste.choice === 'dislike' && <Text style={[type.label, { marginTop: space.xs, textAlign: 'center' }]}>Disliked · Still plays from here</Text>}
        <View style={styles.actions}>
          <Button title="Play" icon="play" loading={starting === 'play'} disabled={starting !== null} onPress={() => playAll(false)} style={{ flex: 1 }} />
          <Button title="Shuffle" icon="shuffle" variant="secondary" loading={starting === 'shuffle'} disabled={starting !== null} onPress={() => playAll(true)} style={{ flex: 1 }} />
        </View>
        <View style={styles.secondary}>
          <FavoriteAction itemId={id} isFavorite={a.UserData?.IsFavorite} />
          <RadioAction itemId={id} name={a.Name} />
          {canRequestMusic && <MoreAlbumsAction artist={a} />}
        </View>
      </View>

      {a.Overview ? (
        <Text style={styles.bio} numberOfLines={bioOpen ? undefined : 3} onPress={() => setBioOpen(!bioOpen)}>
          {a.Overview}
        </Text>
      ) : null}

      {sectionsFailed && (
        <Message
          compact
          title="Couldn't load songs and albums"
          detail="Check your connection to Jellyfin and try again."
          action={
            <Button
              title="Try again"
              variant="secondary"
              loading={sections.some((q) => q.isRefetching)}
              onPress={() => sections.forEach((q) => q.refetch())}
            />
          }
        />
      )}

      {topTracks.length > 0 && (
        <>
          <SectionHeader title="Top songs" />
          {topTracks.slice(0, 5).map((t, i) => (
            <TrackRow key={t.id} track={t} subtitle={t.album} onPress={() => player.play(topTracks, i, { source: `${a.Name}: top songs` })} />
          ))}
        </>
      )}

      {albums.data?.Items.length ? (
        <>
          <SectionHeader title="Discography" />
          <TileRow items={albums.data.Items} />
        </>
      ) : null}

      {features.length > 0 && (
        <>
          <SectionHeader title="Appears on" />
          <TileRow items={features} />
        </>
      )}
      <View style={{ height: space.xxl }} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  header: { alignItems: 'center', padding: space.lg },
  actions: { flexDirection: 'row', gap: space.md, marginTop: space.lg, alignSelf: 'stretch' },
  secondary: { flexDirection: 'row', justifyContent: 'center', alignSelf: 'stretch', gap: space.sm, marginTop: space.lg },
  bio: { ...type.label, lineHeight: 20, paddingHorizontal: space.lg, color: colors.textDim },
});

// If this screen crashes, show a fallback here instead of losing the whole app.
export { ErrorBoundary } from '../../components/ScreenError';
