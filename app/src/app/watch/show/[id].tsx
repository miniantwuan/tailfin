import { useQuery } from '@tanstack/react-query';
import { useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { FavoriteAction } from '../../../components/FavoriteAction';
import { Button, Chip, Loading, Message, SectionHeader, TextButton } from '../../../components/ui';
import { EpisodeDownloadButton } from '../../../components/VideoDownloadControls';
import { VideoHeader } from '../../../components/VideoHeader';
import { VideoImage, watchState } from '../../../components/VideoTile';
import { WatchedAction } from '../../../components/WatchedAction';
import { video, type VideoItem } from '../../../lib/jellyfin';
import { colors, space, type } from '../../../lib/theme';
import { episodeCode, playVideo, resumeSeconds, runtime } from '../../../lib/watch';
import { openVideoMenu, runVideoAction, videoActions } from '../../../lib/videoMenu';
import { useQueryClient } from '@tanstack/react-query';
import { confirmDownloadEpisodes, downloadA11yState, useStartingVideoDownloads, useVideoDownloadChecks, type DownloadCheck } from '../../../lib/videoDownloadActions';
import { useVideoDownload, useVideoDownloads } from '../../../lib/videoDownloads';

export { ErrorBoundary } from '../../../components/ScreenError';

/** Season 1 (or the first real season), not Specials. */
const firstSeason = (list: VideoItem[]) => list.find((s) => (s.IndexNumber ?? 1) > 0) ?? list[0];

export default function Show() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const show = useQuery({ queryKey: ['video', 'item', id], queryFn: () => video.item(id) });
  const seasons = useQuery({ queryKey: ['video', 'seasons', id], queryFn: () => video.seasons(id) });
  const nextUp = useQuery({ queryKey: ['video', 'nextUp', id], queryFn: () => video.nextUp(1, id) });
  const [seasonId, setSeasonId] = useState<string | undefined>();
  // Open on the season of the next episode, else the first.
  useEffect(() => {
    if (seasonId || !seasons.data?.length || nextUp.isLoading) return;
    const next = nextUp.data?.[0];
    setSeasonId(seasons.data.find((s) => s.Id === next?.SeasonId)?.Id ?? firstSeason(seasons.data).Id);
  }, [seasons.data, nextUp.data, nextUp.isLoading, seasonId]);
  const episodes = useQuery({
    queryKey: ['video', 'episodes', id, seasonId],
    queryFn: () => video.episodes(id, seasonId!),
    enabled: Boolean(seasonId),
  });
  // Which episodes of this season can be saved to the phone (account setting and file format).
  const { checks } = useVideoDownloadChecks((episodes.data ?? []).map((e) => e.Id));
  const downloads = useVideoDownloads((st) => st.downloads);
  // "Download season": the episodes that can be saved and aren't on the phone or on the way.
  const toDownload = (episodes.data ?? []).filter((e) => checks[e.Id]?.ok && !downloads[e.Id]);
  const seasonBytes = toDownload.reduce((n, e) => n + (checks[e.Id]?.sizeBytes ?? 0), 0);
  // While "Download season" is starting (planning every episode), a spinner stands in for it.
  const seasonStarting = useStartingVideoDownloads((st) => toDownload.length > 1 && toDownload.every((e) => st.ids[e.Id]));
  const firstEpisode = useQuery({
    queryKey: ['video', 'episodes', id, seasons.data?.length ? firstSeason(seasons.data).Id : undefined],
    queryFn: () => video.episodes(id, firstSeason(seasons.data!).Id),
    enabled: Boolean(seasons.data?.length) && !nextUp.isLoading && !nextUp.data?.length,
  });

  if (show.isLoading || seasons.isLoading) return <Loading />;
  if (show.isError)
    return (
      <Message
        title="Couldn't load this show"
        detail="Check your connection to Jellyfin and try again."
        action={<Button title="Try again" variant="secondary" loading={show.isRefetching} onPress={() => show.refetch()} />}
      />
    );
  if (!show.data) return <Message icon="tv-outline" title="Show not found" detail="It may have been removed from Jellyfin." />;
  const s = show.data;
  // Play the next episode; when there isn't one (not started, or all watched), the very first.
  const next: VideoItem | undefined = nextUp.data?.[0] ?? firstEpisode.data?.[0];
  const code = next ? episodeCode(next) : undefined;
  const playTitle = next ? `${resumeSeconds(next) > 0 ? 'Resume' : 'Play'}${code ? ` ${code}` : ''}` : 'Play';

  return (
    <FlatList
      style={{ backgroundColor: colors.bg }}
      data={episodes.data ?? []}
      keyExtractor={(e) => e.Id}
      ListHeaderComponent={
        <>
          <VideoHeader
            item={s}
            actions={
              <Button
                title={playTitle}
                icon="play"
                // Wait until the next episode is known, so the label doesn't jump from "Play" to "Resume S2 · E3".
                loading={nextUp.isLoading || firstEpisode.isLoading}
                disabled={!next}
                onPress={() => next && playVideo(next)}
                style={{ flex: 1 }}
              />
            }
            secondary={
              <>
                <FavoriteAction itemId={s.Id} isFavorite={s.UserData?.IsFavorite} />
                <WatchedAction itemId={s.Id} played={s.UserData?.Played} />
              </>
            }
          />
          {Boolean(seasons.data?.length) && !seasons.isError && (
            <SectionHeader
              title="Episodes"
              action={
                toDownload.length > 0 ? (
                  seasonStarting ? (
                    <ActivityIndicator color={colors.textDim} accessibilityLabel="Starting downloads" />
                  ) : (
                    <TextButton title="Download season" onPress={() => confirmDownloadEpisodes(toDownload.map((e) => e.Id), seasonBytes)} />
                  )
                ) : undefined
              }
            />
          )}
          {(seasons.data?.length ?? 0) > 1 && (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0, flexShrink: 0 }} contentContainerStyle={styles.seasons}>
              <View accessibilityRole="radiogroup" accessibilityLabel="Season" style={{ flexDirection: 'row', gap: space.sm }}>
                {seasons.data!.map((se) => (
                  <Chip key={se.Id} label={se.Name} radio active={se.Id === seasonId} onPress={() => setSeasonId(se.Id)} />
                ))}
              </View>
            </ScrollView>
          )}
          {seasons.isError && (
            <Message
              title="Couldn't load the episodes"
              detail="Check your connection to Jellyfin and try again."
              action={
                <Button
                  title="Try again"
                  variant="secondary"
                  loading={seasons.isRefetching}
                  onPress={() => {
                    seasons.refetch();
                    nextUp.refetch();
                  }}
                />
              }
            />
          )}
        </>
      }
      ListEmptyComponent={
        episodes.isLoading ? (
          <Loading />
        ) : episodes.isError ? (
          <Message
            title="Couldn't load the episodes"
            detail="Check your connection to Jellyfin and try again."
            action={<Button title="Try again" variant="secondary" loading={episodes.isRefetching} onPress={() => episodes.refetch()} />}
          />
        ) : seasons.data && !seasons.isError ? (
          <Message
            icon="tv-outline"
            title={seasons.data.length ? 'No episodes in this season yet' : 'No episodes yet'}
            detail="They'll show up here once they're on Jellyfin."
          />
        ) : undefined
      }
      renderItem={({ item }) => <EpisodeRow episode={item} check={checks[item.Id]} />}
      ListFooterComponent={<View style={{ height: space.xxl }} />}
    />
  );
}

function EpisodeRow({ episode: e, check }: { episode: VideoItem; check?: DownloadCheck }) {
  const offered = Boolean(check?.ok);
  const download = useVideoDownload(e.Id);
  // The download button's taps are the row's screen-reader actions too (DESIGN.md §2 rows with buttons).
  const actions = videoActions(e, useQueryClient(), 'showPage', { downloadable: offered });
  const time = runtime(e.RunTimeTicks);
  const title = `${e.IndexNumber != null ? `${e.IndexNumber}. ` : ''}${e.Name}`;
  return (
    <Pressable
      onPress={() => playVideo(e)}
      onLongPress={() => openVideoMenu(e, 'showPage')}
      accessibilityActions={actions.map((x) => ({ name: x.label, label: x.label }))}
      onAccessibilityAction={(ev) => {
        const x = actions.find((y) => y.label === ev.nativeEvent.actionName);
        if (x) runVideoAction(x);
      }}
      accessibilityRole="button"
      accessibilityLabel={[title, time, watchState(e), downloadA11yState(download)].filter(Boolean).join(', ')}
      accessibilityHint={resumeSeconds(e) > 0 ? 'Resumes where you left off' : 'Plays this episode'}
      style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.surface }]}
    >
      <VideoImage item={e} shape="still" width={120} />
      <View style={{ flex: 1 }}>
        <Text style={[type.body, { fontWeight: '600' }]} numberOfLines={2}>
          {title}
        </Text>
        {time ? <Text style={type.small}>{time}</Text> : null}
        {e.Overview ? (
          <Text style={[type.label, { marginTop: space.xs }]} numberOfLines={2}>
            {e.Overview}
          </Text>
        ) : null}
      </View>
      <View style={{ alignSelf: 'center' }}>
        <EpisodeDownloadButton item={e} offered={offered} />
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  seasons: { gap: space.sm, paddingHorizontal: space.lg, paddingBottom: space.sm },
  row: { flexDirection: 'row', gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.sm },
});
