// Movie page on the TV: Play / Resume (focused on landing), Play from start, and Subtitles & audio chosen
// before playing (owner, 2026-12-01), remembered for this movie like the phone's player remembers it.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import { ScrollView, View, type HostInstance } from 'react-native';
import { video } from '../../../lib/jellyfin';
import { colors, tvSafe } from '../../../lib/theme';
import { videoActions } from '../../../lib/videoMenu';
import { clock, resumeSeconds } from '../../../lib/watch';
import { DetailHeader } from '../../components/DetailHeader';
import { TvButton } from '../../components/Focus';
import { TvLoading, TvMessage } from '../../components/States';
import { TextPanel } from '../../components/TextPanel';
import { TracksPanel } from '../../components/TracksPanel';
import { VideoMenuPanel } from '../../components/VideoMenuPanel';
import { handFocusBack, requestFocus } from '../../lib/focus';
import { knownVideo, playTv } from '../../lib/routes';
import { trackSummary, useTrackChoice } from '../../lib/trackChoice';

export default function TvMovie() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const q = useQuery({ queryKey: ['video', 'item', id], queryFn: () => video.item(id), placeholderData: () => knownVideo(id) });
  const tracks = useTrackChoice(id, id);
  const qc = useQueryClient();
  const [panel, setPanel] = useState<'tracks' | 'more' | 'overview' | null>(null);
  const playRef = useRef<HostInstance>(null);
  const tracksRef = useRef<HostInstance>(null);
  const moreRef = useRef<HostInstance>(null);
  const overviewRef = useRef<HostInstance>(null);
  const panelNow = useRef(panel);
  panelNow.current = panel;
  // Back from the player: focus on Play/Resume again (§9 "coming back puts focus on whatever opened it").
  const visits = useRef(0);
  useFocusEffect(
    useCallback(() => {
      visits.current += 1;
      if (visits.current > 1) setTimeout(() => requestFocus(playRef.current), 50);
    }, []),
  );
  // Closing a panel puts focus back on what opened it. "More options" itself goes when its last action
  // does (Remove from Continue watching on an unwatched movie can't: Mark watched is always there).
  const closePanel = useCallback(() => {
    const opener = panelNow.current === 'tracks' ? tracksRef : panelNow.current === 'more' ? moreRef : overviewRef;
    handFocusBack(() => opener.current ?? playRef.current, () => setPanel(null));
  }, []);

  if (q.isLoading) return <TvLoading />;
  if (q.isError)
    return (
      <TvMessage title="Couldn't load this movie" detail="Check your connection to Jellyfin and try again.">
        <TvButton title="Try again" preferred loading={q.isRefetching} onPress={() => q.refetch()} />
        <TvButton title="Back" onPress={() => router.back()} />
      </TvMessage>
    );
  if (!q.data)
    return (
      <TvMessage icon="film-outline" title="Movie not found" detail="It may have been removed from Jellyfin.">
        <TvButton title="Back" preferred onPress={() => router.back()} />
      </TvMessage>
    );
  const m = q.data;
  const resume = resumeSeconds(m);
  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <ScrollView contentContainerStyle={{ paddingBottom: tvSafe.vertical }}>
        <DetailHeader
          item={m}
          onOverview={() => setPanel('overview')}
          overviewRef={overviewRef}
          note={tracks.failed ? "Couldn't load the subtitles and audio. You can choose them while watching." : trackSummary(tracks)}
          actions={
            <>
              <TvButton ref={playRef} title={resume > 0 ? `Resume ${clock(resume)}` : 'Play'} icon="play" variant="primary" preferred onPress={() => playTv(m)} />
              {resume > 0 && <TvButton title="Play from start" onPress={() => playTv(m, { fromStart: true })} />}
              {tracks.loading ? (
                <TvButton title="Subtitles & audio" loading />
              ) : tracks.hasChoices ? (
                <TvButton ref={tracksRef} title="Subtitles & audio" icon="chatbox-ellipses-outline" onPress={() => setPanel('tracks')} />
              ) : null}
              {/* Mark watched and Remove from Continue watching (the hold menu's actions, §9). */}
              <TvButton ref={moreRef} title="More options" icon="ellipsis-horizontal" onPress={() => setPanel('more')} />
            </>
          }
        />
      </ScrollView>
      {panel === 'more' ? <VideoMenuPanel item={m} actions={videoActions(m, qc, 'showPage')} anchor={moreRef.current} onClose={closePanel} /> : null}
      {panel === 'overview' && m.Overview ? <TextPanel title={m.Name} text={m.Overview} onClose={closePanel} /> : null}
      {panel === 'tracks' && tracks.playback ? (
        <TracksPanel
          audio={tracks.playback.audioTracks}
          subtitles={tracks.playback.subtitleTracks}
          audioIndex={tracks.audioIndex}
          subtitleIndex={tracks.subtitleIndex}
          note="Remembered for this movie."
          onChoose={(kind, index) => void tracks.choose(kind, index)}
          onClose={closePanel}
        />
      ) : null}
    </View>
  );
}

export { TvScreenError as ErrorBoundary } from '../../components/TvScreenError';
