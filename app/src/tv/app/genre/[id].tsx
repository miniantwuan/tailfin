// A music genre on the TV (DESIGN.md "Music genres" and §9 "Music"; the phone's genre page): Play radio and
// Shuffle at the left, then the genre's top artists and albums at the right. First landing: Play radio.
import { useQuery } from '@tanstack/react-query';
import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { useWindowDimensions } from 'react-native';
import { genreCovers } from '../../../components/GenreCard';
import { Collage } from '../../../components/MixCard';
import { imageUrl, music } from '../../../lib/jellyfin';
import { GENRE_FAMILIES_KEY, loadGenreFamilies } from '../../../lib/genreFamilies';
import { player, toTrack } from '../../../lib/player';
import { notForMixes } from '../../../lib/shuffle';
import { useShuffling } from '../../../lib/shufflePlay';
import { withoutDisliked } from '../../../lib/taste';
import { space } from '../../../lib/theme';
import { TvButton } from '../../components/Focus';
import { MusicPage, PAGE_ART, PageHeading, pageListWidth, usePageListPadding } from '../../components/MusicPage';
import { artPx, MusicTile } from '../../components/MusicTile';
import { TvLoading, TvMessage } from '../../components/States';
import { TileWrap, WRAP_COLUMNS } from '../../components/TileWrap';
import { MusicGrid } from '../../components/MusicGrid';
import { notice, openMusicItem, openNowPlaying, shuffleTracks } from '../../lib/music';

export default function TvGenre() {
  const { id, name } = useLocalSearchParams<{ id: string; name?: string }>();
  const families = useQuery({ queryKey: GENRE_FAMILIES_KEY, queryFn: loadGenreFamilies, staleTime: 30 * 60_000 });
  const info = families.data?.find((g) => g.key === id);
  const radioBusy = useShuffling((st) => st.key === `genre:${id}`);
  const [starting, setStarting] = useState<'radio' | 'shuffle' | null>(null);
  const listPadding = usePageListPadding();
  const { width: screenW } = useWindowDimensions();
  const title = name ?? info?.name ?? 'Genre';

  if (families.isLoading) return <TvLoading />;
  if (families.isError && !families.data) {
    return (
      <TvMessage title="Couldn't load this genre" detail="Check your connection to Jellyfin and try again.">
        <TvButton title="Try again" preferred loading={families.isRefetching} onPress={() => families.refetch()} />
      </TvMessage>
    );
  }
  const albums = info?.albums ?? [];
  const artists = info?.artists.slice(0, 8) ?? [];

  // The same songs as the phone's genre page: from the genre's albums, without interludes, live cuts and
  // anything disliked (Your music taste).
  const start = async (which: 'radio' | 'shuffle') => {
    if (starting || !info) return;
    setStarting(which);
    try {
      const r = await music.songsFromAlbums(info.albums.map((a) => a.Id), 150, info.genreIds);
      const tracks = await withoutDisliked(r.Items.map(toTrack).filter((t) => !notForMixes(t)));
      if (!tracks.length) return notice('Nothing in this genre can play right now.');
      if (which === 'radio') await shuffleTracks(tracks, `${title} radio`, `genre:${id}`);
      else {
        player.play(tracks, 0, { shuffle: true, source: title });
        openNowPlaying();
      }
    } catch {
      notice("Couldn't start playback. Check your connection to Jellyfin and try again.");
    } finally {
      setStarting(null);
    }
  };

  return (
    <MusicPage
      art={<Collage covers={info ? genreCovers(info, artPx(PAGE_ART / 2)) : []} width={PAGE_ART} height={PAGE_ART} />}
      title={title}
      lines={[info ? `${info.albumCount} ${info.albumCount === 1 ? 'album' : 'albums'} · ${info.artistCount} ${info.artistCount === 1 ? 'artist' : 'artists'}` : 'No albums in this genre yet']}
      actions={
        <>
          {!albums.length ? <TvButton title="Back" icon="arrow-back" preferred onPress={() => router.back()} /> : null}
          <TvButton title="Play radio" icon="radio" variant="primary" preferred={albums.length > 0} loading={starting === 'radio' || radioBusy} disabled={!albums.length} onPress={() => start('radio')} />
          <TvButton title="Shuffle" icon="shuffle" loading={starting === 'shuffle'} disabled={!albums.length} onPress={() => start('shuffle')} />
        </>
      }
    >
      {/* Albums are drawn a few rows at a time (a genre can hold hundreds); the artists sit above them. */}
      <MusicGrid
        items={albums}
        keyOf={(i) => i.Id}
        columns={WRAP_COLUMNS}
        inset={space.md}
        width={pageListWidth(screenW)}
        paddingTop={listPadding.paddingTop}
        paddingBottom={listPadding.paddingBottom}
        header={
          <>
            {artists.length ? (
              <>
                <PageHeading title="Top artists" first />
                <TileWrap
                  items={artists}
                  keyOf={(i) => i.Id}
                  renderTile={(i, width) => <MusicTile width={width} round title={i.Name} uri={imageUrl(i, artPx(width))} placeholderIcon="person-outline" onPress={() => openMusicItem(i)} />}
                />
              </>
            ) : null}
            {albums.length ? <PageHeading title="Albums" first={!artists.length} /> : null}
          </>
        }
        renderTile={(i, width) => <MusicTile width={width} title={i.Name} subtitle={i.AlbumArtist} uri={imageUrl(i, artPx(width))} placeholderIcon="disc-outline" onPress={() => openMusicItem(i)} />}
      />
    </MusicPage>
  );
}

export { TvScreenError as ErrorBoundary } from '../../components/TvScreenError';
