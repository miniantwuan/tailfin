import { useQuery } from '@tanstack/react-query';
import { router, useFocusEffect } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import { Alert, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { DjCard, MixCard } from '../../components/MixCard';
import { GoToDownloads } from '../../components/DownloadAction';
import { HorizontalRow, TileRow } from '../../components/TileRow';
import { TrackRow } from '../../components/TrackRow';
import { Button, Loading, Message, SectionHeader, TextButton } from '../../components/ui';
import { music, video, type Item } from '../../lib/jellyfin';
import { VideoTile } from '../../components/VideoTile';
import { RecapCard } from '../../components/RecapCard';
import { MENU_BUTTON_INSET, MenuButton } from '../../components/AppMenu';
import { playVideo } from '../../lib/watch';
import { upNextMenu, useUpNext } from '../../lib/useUpNext';
import { PlayOnTvButton } from '../../components/PlayOnTvButton';
import { yourMix } from '../../lib/mixes';
import { notForMixes } from '../../lib/shuffle';
import { player, toTrack } from '../../lib/player';
import { shufflePlay } from '../../lib/shufflePlay';
import { useTasteLocal, withoutDisliked } from '../../lib/taste';
import { useSession } from '../../lib/session';
import { colors, space, touch, type } from '../../lib/theme';
import { twuanflix, twuanflixConfigured } from '../../lib/twuanflix';

export default function Home() {
  const name = useSession((s) => s.session?.userName);
  const recent = useQuery({ queryKey: ['home', 'recentlyAdded'], queryFn: () => music.recentlyAdded() });
  const played = useQuery({ queryKey: ['home', 'recentlyPlayed'], queryFn: () => music.recentlyPlayedTracks(10) });
  const artists = useQuery({ queryKey: ['home', 'favoriteArtists'], queryFn: () => music.favoriteArtists() });
  // Same key as Library > Favorites, so both stay in sync.
  const favSongs = useQuery({ queryKey: ['favorites', 'tracks'], queryFn: () => music.favoriteTracks() });
  // Daily mixes and Discover come from the Twuanflix server; the row simply hides without one.
  const mixes = useQuery({ queryKey: ['mixes'], queryFn: twuanflix.mixes, enabled: twuanflixConfigured(), staleTime: 30 * 60_000 });

  // Made for you follows Your music taste: after a change made anywhere, refetch when Home is back in front.
  const tasteVersion = useRef(useTasteLocal.getState().version);
  useFocusEffect(
    useCallback(() => {
      const now = useTasteLocal.getState().version;
      if (now === tasteVersion.current) return;
      tasteVersion.current = now;
      if (twuanflixConfigured()) void mixes.refetch();
    }, [mixes]),
  );

  // Movies and TV in progress (shared with the Watch tab). Hides when there's nothing, or no video library.
  // The same merged row as the Watch tab: half-watched things and next episodes.
  const upNext = useUpNext();

  const sections = [recent, played, artists, favSongs];
  const refreshing = sections.some((q) => q.isRefetching) || mixes.isRefetching;
  const allLoading = sections.every((q) => q.isLoading);
  const allFailed = sections.every((q) => q.isError);
  const refresh = () => {
    recent.refetch();
    played.refetch();
    artists.refetch();
    favSongs.refetch();
    upNext.queries.forEach((q) => q.refetch());
    if (twuanflixConfigured()) mixes.refetch();
  };

  const [starting, setStarting] = useState<'shuffle' | 'mix' | null>(null);
  const start = async (which: 'shuffle' | 'mix') => {
    setStarting(which);
    try {
      if (which === 'mix') {
        const mix = await yourMix();
        if (!mix.tracks.length) return Alert.alert('No songs yet', 'Add some music to your Jellyfin library first.');
        // Open on one of your own songs, not a random top-up; the rest in a smooth shuffle.
        const first = mix.personalCount ? Math.floor(Math.random() * mix.personalCount) : 0;
        await shufflePlay(mix.tracks, 'Your top songs', 'top-songs', first);
      } else {
        // Interludes, skits and live recordings make sense inside their album, not in a library-wide shuffle.
        // Leaves out what the person disliked (Your music taste), as the server's own picks do.
        const tracks = await withoutDisliked((await music.shuffleAll()).Items.map(toTrack).filter((t) => !notForMixes(t)));
        if (!tracks.length) return Alert.alert('No songs yet', 'Add some music to your Jellyfin library first.');
        await shufflePlay(tracks, 'Shuffle all');
      }
    } catch {
      Alert.alert("Couldn't start playback", 'Check your connection to Jellyfin and try again.');
    } finally {
      setStarting(null);
    }
  };

  const recentTracks = played.data?.Items.map(toTrack) ?? [];
  const favoriteTracks = favSongs.data?.Items.map(toTrack) ?? [];
  const favoriteArtists = artists.data?.Items ?? [];

  return (
    <SafeAreaView edges={['top']} style={{ flex: 1, backgroundColor: colors.bg }}>
      <ScrollView refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={colors.accent} />}>
        {/* Title row (DESIGN.md §3): the greeting over the name, the menu button centred on the name line. */}
        <View style={styles.header}>
          <Text style={[type.label, styles.greeting]}>{greeting()}</Text>
          <View style={styles.titleRow}>
            <MenuButton side="music" />
            <Text style={[type.title, { flex: 1 }]} numberOfLines={1}>
              {name}
            </Text>
            {/* Pick a TV or speaker before choosing what to play (owner, 2026-12-25; DESIGN.md §3 title row). */}
            <View style={styles.playOnTv}>
              <PlayOnTvButton lookOnPress />
            </View>
          </View>
        </View>
        <RecapCard kind="music" />

        <View style={styles.quick}>
          <Button
            title="Shuffle all"
            icon="shuffle"
            loading={starting === 'shuffle'}
            disabled={starting === 'mix'}
            onPress={() => start('shuffle')}
            style={{ flex: 1 }}
          />
          <Button
            title="Your top songs"
            icon="musical-notes"
            variant="secondary"
            loading={starting === 'mix'}
            disabled={starting === 'shuffle'}
            onPress={() => start('mix')}
            style={{ flex: 1 }}
          />
        </View>

        {allLoading && <Loading />}
        {allFailed && (
          <Message
            title="Couldn't load your music"
            detail="Check your connection to Jellyfin and try again."
            action={
              <View style={{ alignItems: 'center', gap: space.md }}>
                <Button title="Try again" variant="secondary" loading={refreshing} onPress={refresh} />
                <GoToDownloads />
              </View>
            }
          />
        )}

        {!allLoading && !!upNext.items.length && (
          <>
            <SectionHeader title="Continue watching" action={<TextButton title="See all" onPress={() => router.navigate('/watch')} />} />
            <HorizontalRow
              data={upNext.items}
              keyExtractor={(i) => i.Id}
              renderItem={(i) => <VideoTile item={i} shape="still" onPlay={() => playVideo(i)} menuContext={upNextMenu(i)} />}
            />
          </>
        )}

        {!!mixes.data?.mixes.length && (
          <>
            <SectionHeader title="Made for you" />
            <DjCard />
            <View style={{ height: space.lg }} />
            <HorizontalRow data={mixes.data.mixes} keyExtractor={(m) => m.id} renderItem={(m) => <MixCard mix={m} />} />
          </>
        )}

        {(artists.data || favSongs.data) && (
          <>
            <SectionHeader
              title="Favorites"
              action={<TextButton title="See all" onPress={() => router.push('/library?tab=favorites')} />}
            />
            {favoriteArtists.length > 0 && <TileRow items={favoriteArtists} size={96} />}
            {favoriteTracks.slice(0, 5).map((t, i) => (
              <TrackRow key={`fav-${t.id}`} track={t} onPress={() => player.play(favoriteTracks, i, { source: 'Favorites' })} />
            ))}
            {artists.isSuccess && favSongs.isSuccess && !favoriteArtists.length && !favoriteTracks.length && (
              <Text style={styles.hint}>Tap Favorite on an artist's page, or the heart on the player, to keep them here.</Text>
            )}
          </>
        )}

        <AlbumRow title="Recently added" items={recent.data?.Items} />

        {recentTracks.length > 0 && (
          <>
            <SectionHeader title="Recently played" />
            {recentTracks.slice(0, 6).map((t, i) => (
              <TrackRow key={`${t.id}-${i}`} track={t} onPress={() => player.play(recentTracks, i, { source: 'Recently played' })} />
            ))}
          </>
        )}

        <View style={{ height: space.xxl }} />
      </ScrollView>
    </SafeAreaView>
  );
}

function AlbumRow({ title, items }: { title: string; items?: Item[] }) {
  if (!items?.length) return null;
  return (
    <>
      <SectionHeader title={title} />
      <TileRow items={items} />
    </>
  );
}

function greeting() {
  const h = new Date().getHours();
  return h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}

const styles = StyleSheet.create({
  header: { paddingHorizontal: space.lg, paddingTop: space.lg },
  // Lines the greeting up with the name, past the menu button.
  // The icon's edge on the gutter, like the menu button's picture on the left.
  playOnTv: { marginRight: -(touch.min - 24) / 2 },
  greeting: { marginLeft: touch.min - MENU_BUTTON_INSET + space.sm },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  quick: { flexDirection: 'row', gap: space.md, paddingHorizontal: space.lg, marginTop: space.lg },
  hint: { ...type.label, paddingHorizontal: space.lg },
});

// If this screen crashes, show a fallback here instead of losing the whole app.
export { ErrorBoundary } from '../../components/ScreenError';
