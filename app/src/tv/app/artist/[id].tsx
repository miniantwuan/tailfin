// An artist on the TV (DESIGN.md §9 "Music"; the phone's artist page): Play, Shuffle, Favorite and Radio
// at the left; top songs, the discography and "Appears on" at the right. First landing: Play.
import { useQuery } from '@tanstack/react-query';
import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, ScrollView, Text, View } from 'react-native';
import { Artwork } from '../../../components/ui';
import { imageUrl, JellyfinError, music, type Item } from '../../../lib/jellyfin';
import { toTrack } from '../../../lib/player';
import { EmptyMixError, startRadio } from '../../../lib/radio';
import { colors, space, tvType } from '../../../lib/theme';
import { TvButton } from '../../components/Focus';
import { MusicPage, PAGE_ART, PageHeading, TvFavoriteButton, usePageListPadding } from '../../components/MusicPage';
import { artPx, MusicTile } from '../../components/MusicTile';
import { TvLoading, TvMessage } from '../../components/States';
import { TileWrap } from '../../components/TileWrap';
import { TvTrackRow } from '../../components/TvTrackRow';
import { notice, openMusicItem, openNowPlaying, playTracks, shuffleTracks } from '../../lib/music';

export default function TvArtist() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const [starting, setStarting] = useState<'play' | 'shuffle' | 'radio' | null>(null);
  const artist = useQuery({ queryKey: ['item', id], queryFn: () => music.item(id) });
  const albums = useQuery({ queryKey: ['artistAlbums', id], queryFn: () => music.artistAlbums(id) });
  const appearsOn = useQuery({ queryKey: ['artistAppearsOn', id], queryFn: () => music.artistAppearsOn(id) });
  const top = useQuery({ queryKey: ['artistTop', id], queryFn: () => music.artistTopTracks(id) });
  const listPadding = usePageListPadding();

  if (artist.isLoading) return <TvLoading />;
  if (artist.error instanceof JellyfinError && artist.error.status === 404) {
    return (
      <TvMessage title="Artist not found" detail="They may have been removed from your library.">
        <TvButton title="Back" preferred onPress={() => router.back()} />
      </TvMessage>
    );
  }
  if (!artist.data) {
    return (
      <TvMessage title="Couldn't load this artist" detail="Check your connection to Jellyfin and try again.">
        <TvButton title="Try again" preferred loading={artist.isRefetching} onPress={() => artist.refetch()} />
      </TvMessage>
    );
  }
  const a = artist.data;
  const sections = [albums, appearsOn, top];
  const sectionsFailed = sections.every((q) => q.isError);
  const topTracks = (top.data?.Items.map(toTrack) ?? []).slice(0, 5);
  const own = albums.data?.Items ?? [];
  const ownIds = new Set(own.map((x) => x.Id));
  const features = appearsOn.data?.Items.filter((x) => !ownIds.has(x.Id)) ?? [];

  // Every song is fetched first, so the button shows loading until it starts (DESIGN.md §4).
  const playAll = async (shuffle: boolean) => {
    if (starting) return;
    setStarting(shuffle ? 'shuffle' : 'play');
    try {
      const tracks = (await music.artistAllTracks(id)).Items.map(toTrack);
      if (shuffle) await shuffleTracks(tracks, a.Name, `artist:${id}`);
      else if (tracks.length) playTracks(tracks, 0, a.Name);
      else notice('No songs to play here yet.');
    } catch {
      notice("Couldn't start playback. Check your connection to Jellyfin and try again.");
    } finally {
      setStarting(null);
    }
  };
  const radio = async () => {
    if (starting) return;
    setStarting('radio');
    try {
      if (await startRadio({ id, name: a.Name }, { openPlayer: false })) openNowPlaying();
    } catch (err) {
      notice(err instanceof EmptyMixError ? 'No similar songs to play yet.' : "Couldn't start radio. Check your connection to Jellyfin and try again.");
    } finally {
      setStarting(null);
    }
  };
  const albumTile = (i: Item, width: number) => (
    <MusicTile width={width} title={i.Name} subtitle={i.ProductionYear ? String(i.ProductionYear) : i.AlbumArtist} uri={imageUrl(i, artPx(width))} placeholderIcon="disc-outline" onPress={() => openMusicItem(i)} />
  );

  return (
    <MusicPage
      art={<Artwork uri={imageUrl(a, artPx(PAGE_ART))} size={PAGE_ART} rounded placeholderIcon="person-outline" />}
      title={a.Name}
      lines={[a.Genres?.slice(0, 3).join(' · ')]}
      actions={
        <>
          <TvButton title="Play" icon="play" variant="primary" preferred loading={starting === 'play'} onPress={() => playAll(false)} />
          <TvButton title="Shuffle" icon="shuffle" loading={starting === 'shuffle'} onPress={() => playAll(true)} />
          <TvButton title="Radio" icon="radio" loading={starting === 'radio'} onPress={radio} />
          <TvFavoriteButton itemId={id} isFavorite={a.UserData?.IsFavorite} />
        </>
      }
    >
      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={listPadding}>
        {sectionsFailed ? (
          <View style={{ alignItems: 'flex-start', gap: space.md, paddingHorizontal: space.md }}>
            <Text style={tvType.body}>Couldn&apos;t load songs and albums. Check your connection to Jellyfin and try again.</Text>
            <TvButton title="Try again" loading={sections.some((q) => q.isRefetching)} onPress={() => sections.forEach((q) => q.refetch())} />
          </View>
        ) : sections.every((q) => q.isLoading) ? (
          <ActivityIndicator color={colors.accent} accessibilityLabel="Loading" style={{ marginTop: space.xxl }} />
        ) : null}
        {topTracks.length ? (
          <>
            <PageHeading title="Top songs" first />
            {topTracks.map((t, i) => (
              <TvTrackRow key={t.id} track={t} subtitle={t.album} onPress={() => playTracks(topTracks, i, `${a.Name}: top songs`)} />
            ))}
          </>
        ) : null}
        {own.length ? (
          <>
            <PageHeading title="Discography" first={!topTracks.length} />
            <TileWrap items={own} keyOf={(i) => i.Id} renderTile={albumTile} />
          </>
        ) : null}
        {features.length ? (
          <>
            <PageHeading title="Appears on" first={!topTracks.length && !own.length} />
            <TileWrap items={features} keyOf={(i) => i.Id} renderTile={albumTile} />
          </>
        ) : null}
      </ScrollView>
    </MusicPage>
  );
}

export { TvScreenError as ErrorBoundary } from '../../components/TvScreenError';
