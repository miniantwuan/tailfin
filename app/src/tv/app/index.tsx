// Home on the TV (DESIGN.md §9 "Music"; the phone's Home tab's data): Continue watching first (a TV is
// mostly for TV; owner, 2026-12-25), then "Jump into music": what's playing, the DJ, Shuffle all, Your top
// songs and the daily mixes as one row of tiles, so starting music is Down, Select. Then Favorites,
// Recently added, Recently played. The TV opens here.
import { useQuery } from '@tanstack/react-query';
import { router } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ScrollView, View } from 'react-native';
import { DjPicture } from '../../components/DjPicture';
import { MixArtwork } from '../../components/MixCard';
import { imageUrl, music, video, type Item, type VideoItem } from '../../lib/jellyfin';
import { toTrack, useCurrentTrack, usePlayer } from '../../lib/player';
import { colors, radius, space, tvSafe } from '../../lib/theme';
import { twuanflix, twuanflixConfigured, type Mix } from '../../lib/twuanflix';
import { NEXT_UP_HIDDEN_KEY, withoutHidden, type VideoMenuContext } from '../../lib/videoMenu';
import { resumeSeconds } from '../../lib/watch';
import { TvButton } from '../components/Focus';
import { MusicNotice } from '../components/MusicNotice';
import { MusicShelf } from '../components/MusicShelf';
import { artPx, MUSIC_TILE, MusicTile } from '../components/MusicTile';
import { NavRow } from '../components/NavRow';
import { TvLoading, TvMessage } from '../components/States';
import { TvShelf } from '../components/TvShelf';
import { VideoMenuPanel } from '../components/VideoMenuPanel';
import { openMusicItem, openNowPlaying, playDj, playTopSongs, playTracks, shuffleAll } from '../lib/music';
import { handFocusBack } from '../lib/focus';
import { useTopLevelBack } from '../lib/nav';
import { playTv } from '../lib/routes';
import { useShelfPage } from '../lib/shelfPage';
import { LAST_WATCHED_KEY, mergeUpNext, upNextNote } from '../lib/upNext';

type Start = 'now' | 'dj' | 'shuffle' | 'top';
type Jump = { start: Start } | Mix;
const START_ICON = { shuffle: 'shuffle', top: 'musical-notes' } as const;

export default function TvHome() {
  useTopLevelBack('home');
  // The same queries (and cache keys) as the phone's Home tab.
  const recent = useQuery({ queryKey: ['home', 'recentlyAdded'], queryFn: () => music.recentlyAdded() });
  const played = useQuery({ queryKey: ['home', 'recentlyPlayed'], queryFn: () => music.recentlyPlayedTracks(10) });
  const artists = useQuery({ queryKey: ['home', 'favoriteArtists'], queryFn: () => music.favoriteArtists() });
  const mixes = useQuery({ queryKey: ['mixes'], queryFn: twuanflix.mixes, enabled: twuanflixConfigured(), staleTime: 30 * 60_000 });
  const resume = useQuery({ queryKey: ['video', 'resume'], queryFn: () => video.continueWatching(20) });
  const nextUp = useQuery({ queryKey: ['video', 'nextUp'], queryFn: () => video.nextUp(20) });
  const hidden = useQuery({ queryKey: NEXT_UP_HIDDEN_KEY, queryFn: twuanflix.nextUpHidden, enabled: twuanflixConfigured(), retry: 0, staleTime: 5 * 60_000 });
  const watched = useQuery({ queryKey: LAST_WATCHED_KEY, queryFn: () => video.lastWatchedEpisodes(100) });

  const sections = [recent, played, artists];
  const loading = sections.every((q) => q.isLoading) || resume.isLoading || nextUp.isLoading || watched.isLoading || (twuanflixConfigured() && hidden.isLoading);
  const failed = sections.every((q) => q.isError);
  const [refreshing, setRefreshing] = useState(false);
  const refresh = async () => {
    setRefreshing(true);
    await Promise.all([...sections, resume, nextUp, watched].map((q) => q.refetch()));
    if (twuanflixConfigured()) await mixes.refetch();
    setRefreshing(false);
  };

  const [starting, setStarting] = useState<Exclude<Start, 'now'> | null>(null);
  const start = async (which: Exclude<Start, 'now'>) => {
    if (starting) return;
    setStarting(which);
    try {
      await (which === 'shuffle' ? shuffleAll() : which === 'top' ? playTopSongs() : playDj());
    } finally {
      setStarting(null);
    }
  };

  // One row for video (lib/upNext): half-watched and next episodes together, most recently watched first.
  // It waits for all three lists so tiles don't reorder under the ring.
  const videoReady = !resume.isLoading && !nextUp.isLoading && !watched.isLoading && !(twuanflixConfigured() && hidden.isLoading);
  const upNext = useMemo(
    () => (videoReady ? mergeUpNext(resume.data ?? [], withoutHidden(nextUp.data ?? [], hidden.data), watched.data) : []),
    [videoReady, resume.data, nextUp.data, hidden.data, watched.data],
  );
  const recentTracks = played.data?.Items.map(toTrack) ?? [];
  // The DJ needs the Twuanflix server, like the mixes; without one the row hides, as on the phone.
  const current = useCurrentTrack();
  const playing = usePlayer((st) => st.playing);
  const jump: Jump[] = [
    ...(current ? [{ start: 'now' as const }] : []),
    ...(twuanflixConfigured() ? [{ start: 'dj' as const }] : []),
    { start: 'shuffle' as const },
    { start: 'top' as const },
    ...(mixes.data?.mixes ?? []),
  ];
  const jumpKey = (m: Jump) => ('start' in m ? m.start : m.id);
  const albumRows: { key: string; title: string; items: Item[] }[] = [
    { key: 'recent', title: 'Recently added', items: recent.data?.Items ?? [] },
  ];
  const favoriteArtists = artists.data?.Items ?? [];
  const empty = !loading && !failed && !mixes.data?.mixes.length && !upNext.length && !favoriteArtists.length && !recentTracks.length && albumRows.every((r) => !r.items.length);

  // Rows on screen, top to bottom, for the page's own scrolling and its Up/Down safety net.
  const rows = [
    ...(upNext.length ? [{ key: 'resume', first: upNext[0].Id }] : []),
    { key: 'jump', first: jumpKey(jump[0]) },
    ...(favoriteArtists.length ? [{ key: 'artists', first: favoriteArtists[0].Id }] : []),
    ...(albumRows[0].items.length ? [{ key: 'recent', first: albumRows[0].items[0].Id }] : []),
    ...(recentTracks.length ? [{ key: 'played', first: `0-${recentTracks[0].id}` }] : []),
  ];
  const p = useShelfPage(rows);
  // First landing (§9): the first tile of the first row. The tile is remembered, so a "Now playing" tile
  // that appears later doesn't take the landing.
  const landing = useRef<string | undefined>(undefined);
  if (!landing.current && !loading && rows.length) landing.current = `${rows[0].key}:${rows[0].first}`;
  const preferredId = p.firstVisit() ? landing.current : undefined;

  // Holding Select on a Continue watching tile opens the video menu, as on Watch (§9 "Back and the remote").
  const [menu, setMenu] = useState<{ item: VideoItem; context: VideoMenuContext } | null>(null);
  p.pause(Boolean(menu));
  const menuTile = menu ? `resume:${menu.item.Id}` : null;
  const menuOpener = useCallback(() => (menuTile ? (p.tiles.current.get(menuTile) ?? null) : null), [menuTile, p.tiles]);
  const closeMenu = useCallback(() => handFocusBack(menuOpener, () => setMenu(null)), [menuOpener]);
  // The focused tile went away (removed from the menu): focus moves to the tile that took its place, else
  // the one before it, else the next row, so it's never lost (§9 "Where focus goes").
  const heldAt = useRef(0);
  const upNextIds = upNext.map((i) => i.Id).join(',');
  useEffect(() => {
    const was = p.last();
    if (menu || !was || was.row !== 'resume') return;
    const ids = upNextIds ? upNextIds.split(',') : [];
    if (ids.includes(was.id)) return;
    const next = ids[Math.min(heldAt.current, ids.length - 1)];
    p.focus(next ? 'resume' : undefined, next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [upNextIds, menu]);

  const albumShelf = (row: (typeof albumRows)[number]) => (
    <View key={row.key} onLayout={p.rowLayout(row.key)}>
      <MusicShelf
        title={row.title}
        rowKey={row.key}
        items={row.items}
        keyOf={(i) => i.Id}
        tileRefs={p.tiles}
        onTileFocus={(key) => p.noteFocus(row.key, key.slice(row.key.length + 1))}
        renderTile={(i, t) => <MusicTile {...t} title={i.Name} subtitle={i.AlbumArtist} uri={imageUrl(i, artPx(MUSIC_TILE))} placeholderIcon="disc-outline" onPress={() => openMusicItem(i)} />}
      />
    </View>
  );

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <NavRow current="home" />
      {loading ? (
        <TvLoading />
      ) : failed ? (
        <TvMessage title="Couldn't load your music" detail="Check your connection to Jellyfin and try again.">
          <TvButton title="Try again" preferred loading={refreshing} onPress={refresh} />
        </TvMessage>
      ) : empty ? (
        <TvMessage icon="musical-notes" title="No music yet" detail="Music added to your Jellyfin library will appear here." />
      ) : (
        <ScrollView {...p.pageProps} contentContainerStyle={{ paddingBottom: tvSafe.vertical + space.xl }}>
          {upNext.length ? (
            <View onLayout={p.rowLayout('resume')}>
              <TvShelf
                rowKey="resume"
                title="Continue watching"
                items={upNext}
                note={upNextNote}
                titleLines={1}
                tight
                shape="still"
                tileRefs={p.tiles}
                preferredId={preferredId}
                onTileFocus={(_, i) => {
                  heldAt.current = Math.max(0, upNext.findIndex((x) => x.Id === i.Id));
                  p.noteFocus('resume', i.Id);
                }}
                onSelect={(i) => playTv(i)}
                // A next episode's menu has "Hide next episode"; a half-watched one's has "Remove from Continue watching".
                onHold={(_, i) => setMenu({ item: i, context: resumeSeconds(i) > 0 ? undefined : 'nextUp' })}
                hint={(i) => (resumeSeconds(i) > 0 ? 'Resumes playing' : 'Starts playing')}
              />
            </View>
          ) : null}

          <View onLayout={p.rowLayout('jump')}>
            <MusicShelf
              title="Jump into music"
              tight={upNext.length > 0}
              rowKey="jump"
              items={jump}
              keyOf={jumpKey}
              tileRefs={p.tiles}
              preferredId={preferredId}
              onTileFocus={(key) => p.noteFocus('jump', key.slice(5))}
              renderTile={(m, t) =>
                !('start' in m) ? (
                  <MusicTile {...t} titleLines={1} title={m.title} subtitle={m.subtitle} art={<MixArtwork tracks={m.tracks} size={MUSIC_TILE} />} onPress={() => router.push({ pathname: '/mix/[id]', params: { id: m.id } })} />
                ) : m.start === 'now' && current ? (
                  <MusicTile
                    {...t}
                    titleLines={1}
                    title={playing ? 'Now playing' : 'Paused'}
                    subtitle={current.name}
                    uri={current.imageUrl}
                    label={`${playing ? 'Now playing' : 'Paused'}, ${current.name}, ${current.artist}`}
                    hint="Opens Now Playing"
                    onPress={openNowPlaying}
                  />
                ) : m.start === 'dj' ? (
                  <MusicTile {...t} titleLines={1} title="DJ" subtitle={starting === 'dj' ? 'Starting' : 'Nonstop music'} art={<DjPicture size={MUSIC_TILE} />} hint="Starts playing" onPress={() => start('dj')} />
                ) : m.start === 'shuffle' || m.start === 'top' ? (
                  <MusicTile
                    {...t}
                    titleLines={1}
                    title={m.start === 'shuffle' ? 'Shuffle all' : 'Your top songs'}
                    subtitle={starting === m.start ? 'Starting' : m.start === 'shuffle' ? 'Your whole library' : 'Most played'}
                    art={
                      <View style={{ width: MUSIC_TILE, height: MUSIC_TILE, borderRadius: radius.md, backgroundColor: colors.surfaceRaised, alignItems: 'center', justifyContent: 'center' }}>
                        <Ionicons name={START_ICON[m.start]} size={48} color={colors.text} />
                      </View>
                    }
                    hint="Starts playing"
                    onPress={() => start(m.start as 'shuffle' | 'top')}
                  />
                ) : (
                  <View />
                )
              }
            />
          </View>

          {favoriteArtists.length ? (
            <View onLayout={p.rowLayout('artists')}>
              <MusicShelf
                title="Favorites"
                rowKey="artists"
                items={favoriteArtists}
                keyOf={(i) => i.Id}
                tileRefs={p.tiles}
                onTileFocus={(key) => p.noteFocus('artists', key.slice(8))}
                renderTile={(i, t) => <MusicTile {...t} round title={i.Name} uri={imageUrl(i, artPx(MUSIC_TILE))} placeholderIcon="person-outline" onPress={() => openMusicItem(i)} />}
              />
            </View>
          ) : null}

          {albumShelf(albumRows[0])}

          {recentTracks.length ? (
            <View onLayout={p.rowLayout('played')}>
              <MusicShelf
                title="Recently played"
                rowKey="played"
                items={recentTracks.map((t, i) => ({ t, i }))}
                keyOf={({ t, i }) => `${i}-${t.id}`}
                tileRefs={p.tiles}
                onTileFocus={(key) => p.noteFocus('played', key.slice(7))}
                renderTile={({ t, i }, props) => (
                  <MusicTile {...props} title={t.name} subtitle={t.artist} uri={t.imageUrl?.replace(/fill(Height|Width)=\d+/g, (_, side) => `fill${side}=${artPx(MUSIC_TILE)}`)} hint="Starts playing" onPress={() => playTracks(recentTracks, i, 'Recently played')} />
                )}
              />
            </View>
          ) : null}
        </ScrollView>
      )}
      <MusicNotice />
      {menu ? <VideoMenuPanel item={menu.item} context={menu.context} anchor={menuOpener()} onClose={closeMenu} /> : null}
    </View>
  );
}

export { TvScreenError as ErrorBoundary } from '../components/TvScreenError';
