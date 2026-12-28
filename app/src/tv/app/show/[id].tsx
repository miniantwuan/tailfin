// Show page on the TV: Play / Resume the next episode (focused on landing), Subtitles & audio for the
// show (chosen before playing, remembered for every episode), then the season chips (landing on the
// next episode's season) and that season's episodes (landing on the next episode). Same data as the
// phone's show page.
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ScrollView, Text, useWindowDimensions, View, type HostInstance } from 'react-native';
import { video, type VideoItem } from '../../../lib/jellyfin';
import { colors, space, tvSafe, tvType } from '../../../lib/theme';
import { twuanflix, twuanflixConfigured } from '../../../lib/twuanflix';
import { NEXT_UP_HIDDEN_KEY, videoActions, withoutHidden } from '../../../lib/videoMenu';
import { episodeCode, resumeSeconds } from '../../../lib/watch';
import { DetailHeader } from '../../components/DetailHeader';
import { EpisodeRow } from '../../components/EpisodeRow';
import { TvButton, TvChip } from '../../components/Focus';
import { TvLoading, TvMessage } from '../../components/States';
import { TextPanel } from '../../components/TextPanel';
import { TracksPanel } from '../../components/TracksPanel';
import { VideoMenuPanel } from '../../components/VideoMenuPanel';
import { FocusGuide } from '../../components/TvShelf';
import { handFocusBack, requestFocus } from '../../lib/focus';
import { knownVideo, playTv } from '../../lib/routes';
import { trackSummary, useTrackChoice } from '../../lib/trackChoice';

// "No destination" for a focus guide must be an empty list, never undefined: react-native-tvos only tells
// Android about a list, so with undefined the guide kept pointing at the last row it was given. After a
// season switch that row is gone, and Android then refuses to let focus into the list at all (the owner's
// Shield, 2026-12-19: no episode of season 2 could be reached).
const NO_DESTINATIONS: HostInstance[] = [];

/** Season 1 (or the first real season), not Specials (the phone's rule). */
const firstSeason = (list: VideoItem[]) => list.find((s) => (s.IndexNumber ?? 1) > 0) ?? list[0];

export default function TvShow() {
  const { id } = useLocalSearchParams<{ id: string }>();
  // Drawn at once from what the poster knew, then from Jellyfin's full answer.
  const show = useQuery({ queryKey: ['video', 'item', id], queryFn: () => video.item(id), placeholderData: () => knownVideo(id) });
  const seasons = useQuery({ queryKey: ['video', 'seasons', id], queryFn: () => video.seasons(id) });
  const nextUp = useQuery({ queryKey: ['video', 'nextUp', id], queryFn: () => video.nextUp(1, id) });
  const [seasonId, setSeasonId] = useState<string | undefined>();
  useEffect(() => {
    if (seasonId || !seasons.data?.length || nextUp.isLoading) return;
    const next = nextUp.data?.[0];
    setSeasonId(seasons.data.find((s) => s.Id === next?.SeasonId)?.Id ?? firstSeason(seasons.data).Id);
  }, [seasons.data, nextUp.data, nextUp.isLoading, seasonId]);
  const episodes = useQuery({ queryKey: ['video', 'episodes', id, seasonId], queryFn: () => video.episodes(id, seasonId!), enabled: Boolean(seasonId), placeholderData: keepPreviousData });
  // Switching season: the old list stays (dimmed) until the new one arrives, so the page doesn't jump.
  const episodesLoading = seasons.isLoading || episodes.isLoading || (Boolean(seasons.data?.length) && !seasonId);
  const firstEpisode = useQuery({
    queryKey: ['video', 'episodes', id, seasons.data?.length ? firstSeason(seasons.data).Id : undefined],
    queryFn: () => video.episodes(id, firstSeason(seasons.data!).Id),
    enabled: Boolean(seasons.data?.length) && !nextUp.isLoading && !nextUp.data?.length,
  });
  const next: VideoItem | undefined = nextUp.data?.[0] ?? firstEpisode.data?.[0];
  // Subtitles & audio for the episode Play starts, saved for the whole show (as the player saves it).
  const tracks = useTrackChoice(next?.Id, id);
  const qc = useQueryClient();
  // Shows this person removed from Next up (as on Watch), so "Hide next episode" isn't offered twice.
  const hidden = useQuery({ queryKey: NEXT_UP_HIDDEN_KEY, queryFn: twuanflix.nextUpHidden, enabled: twuanflixConfigured(), retry: 0, staleTime: 5 * 60_000 });
  const [panel, setPanel] = useState<'tracks' | 'more' | 'overview' | null>(null);
  const panelNow = useRef(panel);
  panelNow.current = panel;
  // Holding Select on an episode: its menu.
  const [episodeMenu, setEpisodeMenu] = useState<VideoItem | null>(null);

  const playRef = useRef<HostInstance>(null);
  const tracksRef = useRef<HostInstance>(null);
  const moreRef = useRef<HostInstance>(null);
  const overviewRef = useRef<HostInstance>(null);
  const chips = useRef(new Map<string, HostInstance>());
  const rows = useRef(new Map<string, HostInstance>());
  const moreButtons = useRef(new Map<string, HostInstance>());
  const lastEpisode = useRef<string | null>(null);
  const [, rerender] = useState(0);
  // The page scrolls itself (§9): whatever takes focus glides to the middle of the screen, so a focused
  // episode never sits against the top or bottom edge and the season chips stay in view above the first
  // one. Left to Android, the page jumped by the least that showed the row (owner's Shield, 2026-12-19).
  const scroller = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const content = useRef<HostInstance>(null);
  const { height: screenH } = useWindowDimensions();
  const settle = useCallback(
    (host: HostInstance | null | undefined) => {
      const inside = content.current;
      if (!host || !inside || typeof host.measureLayout !== 'function') return;
      host.measureLayout(inside, (_x, y, _w, h) => scroller.current?.scrollTo({ y: Math.max(0, y + h / 2 - screenH / 2), animated: true }));
    },
    [screenH],
  );
  const toTop = useCallback(() => scroller.current?.scrollTo({ y: 0, animated: true }), []);
  // Coming back from the player: the episode that was played, else Play.
  const visits = useRef(0);
  useFocusEffect(
    useCallback(() => {
      visits.current += 1;
      if (visits.current > 1) {
        const key = lastEpisode.current;
        setTimeout(() => requestFocus((key && rows.current.get(key)) || playRef.current), 50);
      }
    }, []),
  );
  // Closing a panel puts focus back on what opened it.
  const closePanel = useCallback(() => {
    const opener = panelNow.current === 'tracks' ? tracksRef : panelNow.current === 'more' ? moreRef : overviewRef;
    handFocusBack(() => opener.current ?? playRef.current, () => setPanel(null));
  }, []);
  const closeEpisodeMenu = useCallback(() => {
    const key = lastEpisode.current;
    handFocusBack(() => (key && rows.current.get(key)) || playRef.current, () => setEpisodeMenu(null));
  }, []);

  if (show.isLoading) return <TvLoading />;
  if (show.isError)
    return (
      <TvMessage title="Couldn't load this show" detail="Check your connection to Jellyfin and try again.">
        <TvButton title="Try again" preferred loading={show.isRefetching} onPress={() => show.refetch()} />
        <TvButton title="Back" onPress={() => router.back()} />
      </TvMessage>
    );
  if (!show.data)
    return (
      <TvMessage icon="tv-outline" title="Show not found" detail="It may have been removed from Jellyfin.">
        <TvButton title="Back" preferred onPress={() => router.back()} />
      </TvMessage>
    );
  const s = show.data;
  const code = next ? episodeCode(next) : undefined;
  const playTitle = next ? `${resumeSeconds(next) > 0 ? 'Resume' : 'Play'}${code ? ` ${code}` : ''}` : 'Play';
  const activeChip = seasonId ? chips.current.get(seasonId) : undefined;
  // Only while the next episode is in the season shown: after a switch to another season its row is gone,
  // and a list pointed at a row that no longer exists can't be entered (owner's Shield, 2026-12-19).
  const nextRow = next && next.SeasonId === seasonId && episodes.data?.some((e) => e.Id === next.Id) ? rows.current.get(next.Id) : undefined;
  // "More options": Mark watched for the whole show, then what the hold menu offers for the episode Play
  // starts (Remove from Continue watching; Hide next episode while it's there).
  const inNextUp = Boolean(next && nextUp.data?.[0]?.Id === next.Id && withoutHidden([next], hidden.data).length);
  const more = [
    // Named for what it covers: on this page it marks every episode, not one.
    ...videoActions(s, qc, 'showPage')
      .filter((a) => a.id === 'watched')
      .map((a) => ({ ...a, label: s.UserData?.Played ? 'Mark all episodes unwatched' : 'Mark all episodes watched' })),
    ...(next ? videoActions(next, qc, inNextUp ? 'nextUp' : 'showPage').filter((a) => a.id === 'removeResume' || a.id === 'removeNextUp') : []),
  ];

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <ScrollView ref={scroller} scrollEnabled={false} scrollsChildToFocus={false} contentContainerStyle={{ paddingBottom: tvSafe.vertical + space.xl }}>
        <View ref={content} collapsable={false}>
        <DetailHeader
          item={s}
          onOverview={() => setPanel('overview')}
          overviewRef={overviewRef}
          note={tracks.failed ? "Couldn't load the subtitles and audio. You can choose them while watching." : trackSummary(tracks)}
          actions={
            <>
              {/* With nothing to play (no episodes yet) there's no Play; the empty message's Back takes focus. */}
              {/* Also while the seasons load: the first episode can't be asked for until they have. */}
              {next || nextUp.isLoading || seasons.isLoading || firstEpisode.isLoading ? (
                <TvButton
                  ref={playRef}
                  title={playTitle}
                  icon="play"
                  variant="primary"
                  preferred
                  onFocus={toTop}
                  loading={!next}
                  onPress={() => next && playTv(next)}
                />
              ) : null}
              {next && tracks.loading ? (
                <TvButton title="Subtitles & audio" loading />
              ) : tracks.hasChoices ? (
                <TvButton ref={tracksRef} title="Subtitles & audio" icon="chatbox-ellipses-outline" onFocus={toTop} onPress={() => setPanel('tracks')} />
              ) : null}
              <TvButton ref={moreRef} title="More options" icon="ellipsis-horizontal" onFocus={toTop} onPress={() => setPanel('more')} />
            </>
          }
        />

        {seasons.isError ? (
          <View style={{ height: 220 }}>
            <TvMessage title="Couldn't load the episodes" detail="Check your connection to Jellyfin and try again.">
              <TvButton title="Try again" loading={seasons.isRefetching} onPress={() => (seasons.refetch(), nextUp.refetch())} />
            </TvMessage>
          </View>
        ) : (
          <>
            <Text style={[tvType.heading, { marginTop: space.xl, paddingHorizontal: tvSafe.horizontal }]} accessibilityRole="header">
              Episodes
            </Text>
            {(seasons.data?.length ?? 0) > 1 && (
              // Entering the chips lands on the season shown (§9).
              <FocusGuide destinations={activeChip ? [activeChip] : NO_DESTINATIONS} style={{ paddingHorizontal: tvSafe.horizontal, marginTop: space.md }}>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: space.sm, paddingVertical: space.xs }}>
                  <View accessibilityRole="radiogroup" accessibilityLabel="Season" style={{ flexDirection: 'row', gap: space.sm }}>
                    {seasons.data!.map((se) => (
                      <TvChip
                        key={se.Id}
                        ref={(v) => {
                          if (v) chips.current.set(se.Id, v);
                          else chips.current.delete(se.Id);
                          if (v && se.Id === seasonId && !activeChip) rerender((n) => n + 1);
                        }}
                        label={se.Name}
                        radio
                        active={se.Id === seasonId}
                        onFocus={() => settle(chips.current.get(se.Id))}
                        onPress={() => setSeasonId(se.Id)}
                      />
                    ))}
                  </View>
                </ScrollView>
              </FocusGuide>
            )}
            <FocusGuide
              // Entering the list lands on the next episode when it's in this season, else the first.
              destinations={nextRow ? [nextRow] : NO_DESTINATIONS}
              autoFocus={!nextRow}
              style={{ paddingHorizontal: tvSafe.horizontal - space.sm, marginTop: space.md, gap: space.xs, opacity: episodes.isPlaceholderData ? 0.5 : 1 }}
            >
              {episodesLoading ? (
                <View style={{ height: 160 }}>
                  <TvLoading />
                </View>
              ) : episodes.isError ? (
                <View style={{ height: 220 }}>
                  <TvMessage title="Couldn't load the episodes" detail="Check your connection to Jellyfin and try again.">
                    <TvButton title="Try again" loading={episodes.isRefetching} onPress={() => episodes.refetch()} />
                  </TvMessage>
                </View>
              ) : !episodes.data?.length ? (
                <View style={{ height: 260 }}>
                  <TvMessage
                    icon="tv-outline"
                    title={seasons.data?.length ? 'No episodes in this season yet' : 'No episodes yet'}
                    detail="They'll show up here once they're on Jellyfin."
                  >
                    <TvButton title="Back" preferred={!next} onPress={() => router.back()} />
                  </TvMessage>
                </View>
              ) : (
                episodes.data.map((e) => (
                  <EpisodeRow
                    key={e.Id}
                    ref={(v) => {
                      if (v) rows.current.set(e.Id, v);
                      else rows.current.delete(e.Id);
                      if (v && e.Id === next?.Id && !nextRow) rerender((n) => n + 1);
                    }}
                    episode={e}
                    onFocus={() => {
                      lastEpisode.current = e.Id;
                      settle(rows.current.get(e.Id));
                    }}
                    onPress={() => playTv(e)}
                    onLongPress={() => setEpisodeMenu(e)}
                    onMore={() => setEpisodeMenu(e)}
                    moreRef={(v) => {
                      if (v) moreButtons.current.set(e.Id, v);
                      else moreButtons.current.delete(e.Id);
                    }}
                  />
                ))
              )}
            </FocusGuide>
          </>
        )}
        </View>
      </ScrollView>
      {panel === 'more' ? <VideoMenuPanel item={s} actions={more} anchor={moreRef.current} onClose={closePanel} /> : null}
      {panel === 'overview' && s.Overview ? <TextPanel title={s.Name} text={s.Overview} onClose={closePanel} /> : null}
      {episodeMenu ? <VideoMenuPanel item={episodeMenu} context="showPage" anchor={moreButtons.current.get(episodeMenu.Id)} onClose={closeEpisodeMenu} /> : null}
      {panel === 'tracks' && tracks.playback ? (
        <TracksPanel
          audio={tracks.playback.audioTracks}
          subtitles={tracks.playback.subtitleTracks}
          audioIndex={tracks.audioIndex}
          subtitleIndex={tracks.subtitleIndex}
          note="Remembered for every episode of this show."
          onChoose={(kind, index) => void tracks.choose(kind, index)}
          onClose={closePanel}
        />
      ) : null}
    </View>
  );
}

export { TvScreenError as ErrorBoundary } from '../../components/TvScreenError';
