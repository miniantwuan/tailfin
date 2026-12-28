// One daily mix or Discover on the TV (DESIGN.md §9 "Music"; the phone's mix page, from the same data as
// Home's "Made for you" row). Saving a mix as a playlist stays on the phone. First landing: Play.
import { useQuery } from '@tanstack/react-query';
import { router, useLocalSearchParams } from 'expo-router';
import { FlatList, Text } from 'react-native';
import { MixArtwork } from '../../../components/MixCard';
import { formatDuration } from '../../../components/ui';
import { toTrack } from '../../../lib/player';
import { useShuffling } from '../../../lib/shufflePlay';
import { normId, useTasteLocal } from '../../../lib/taste';
import { space, tvType } from '../../../lib/theme';
import { twuanflix } from '../../../lib/twuanflix';
import { TvButton } from '../../components/Focus';
import { MusicPage, PAGE_ART, usePageListPadding } from '../../components/MusicPage';
import { TvLoading, TvMessage } from '../../components/States';
import { TvTrackRow } from '../../components/TvTrackRow';
import { playTracks, shuffleTracks } from '../../lib/music';

export default function TvMix() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const shuffling = useShuffling((st) => st.key === `mix:${id}`);
  const mixes = useQuery({ queryKey: ['mixes'], queryFn: twuanflix.mixes, staleTime: 30 * 60_000 });
  const localSongs = useTasteLocal((st) => st.songs);
  const listPadding = usePageListPadding();

  if (mixes.isLoading) return <TvLoading />;
  if (mixes.isError && !mixes.data) {
    return (
      <TvMessage title="Couldn't load this mix" detail="Check your connection and try again.">
        <TvButton title="Try again" preferred loading={mixes.isRefetching} onPress={() => mixes.refetch()} />
      </TvMessage>
    );
  }
  const mix = mixes.data?.mixes.find((m) => m.id === id);
  if (!mix) {
    return (
      <TvMessage icon="musical-notes" title="This mix isn't available" detail="Mixes change every day. Pick one from Home.">
        <TvButton title="Back" preferred onPress={() => router.back()} />
      </TvMessage>
    );
  }
  const tracks = mix.tracks.filter((t) => localSongs[normId(t.Id)] !== 'dislike').map(toTrack);
  const total = tracks.reduce((s, t) => s + t.duration, 0);

  return (
    <MusicPage
      art={<MixArtwork tracks={mix.tracks} size={PAGE_ART} />}
      title={mix.title}
      lines={[mix.subtitle, `${tracks.length} ${tracks.length === 1 ? 'song' : 'songs'} · ${formatDuration(total)}`]}
      actions={
        <>
          {!tracks.length ? <TvButton title="Back" icon="arrow-back" preferred onPress={() => router.back()} /> : null}
          <TvButton title="Play" icon="play" variant="primary" preferred={tracks.length > 0} disabled={!tracks.length} onPress={() => playTracks(tracks, 0, mix.title)} />
          <TvButton title="Shuffle" icon="shuffle" loading={shuffling} disabled={!tracks.length} onPress={() => shuffleTracks(tracks, mix.title, `mix:${id}`)} />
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
        ListEmptyComponent={<Text style={[tvType.body, { paddingHorizontal: space.md }]}>This mix is empty. Play some music and check back tomorrow.</Text>}
        renderItem={({ item, index }) => <TvTrackRow track={item} onPress={() => playTracks(tracks, index, mix.title)} />}
      />
    </MusicPage>
  );
}

export { TvScreenError as ErrorBoundary } from '../../components/TvScreenError';
