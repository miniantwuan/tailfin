// Full-screen video player (DESIGN.md "Watch"): Twuanflix's own controls (VideoControls), landscape
// allowed only here. Everything about playing the video (Jellyfin, reporting, tracks, Next episode,
// downloads, casting) is in lib/useVideoPlayback.ts, shared with the TV app; this screen only draws it.
// Casting (DESIGN.md "Cast") comes in through phoneCasting.
import { Image } from 'expo-image';
import * as ScreenOrientation from 'expo-screen-orientation';
import { lockPortraitOnPhones } from '../lib/orientation';
import { router, useLocalSearchParams } from 'expo-router';
import { isPictureInPictureSupported, VideoView } from 'expo-video';
import { useEffect, useMemo, useRef, useState } from 'react';
import { StatusBar } from 'expo-status-bar';
import { StyleSheet, View } from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { SubtitleOverlay } from '../components/SubtitleOverlay';
import { Button, IconButton, Loading, Message } from '../components/ui';
import { BAR, usePlayerState, VideoControls } from '../components/VideoControls';
import { VideoUpNext } from '../components/VideoUpNext';
import { videoTitles } from '../components/VideoTile';
import { videoImageUrl } from '../lib/jellyfin';
import { videoPlayerOpen } from '../lib/musicCast';
import { useVideoPlayback } from '../lib/useVideoPlayback';
import { phoneCasting } from '../lib/videoPlaybackCast';
import { activeSkip } from '../lib/videoSegments';
import { hasTrackChoices, useVideoTracks } from '../lib/videoTracks';
import { colors, space, touch } from '../lib/theme';

export { ErrorBoundary } from '../components/ScreenError';

export default function WatchPlayer() {
  // paused: picked up from a TV that had it paused (useVideoPlayback: the TV moved on while the phone slept).
  const { id, start, tv, paused } = useLocalSearchParams<{ id: string; start?: string; tv?: string; paused?: string }>();
  // Keyed by the item, so moving on to the next episode always starts a fresh player and session.
  return <Player key={id} id={id} start={start} fromTv={tv === '1'} startPaused={paused === '1'} />;
}

function Player({ id, start, fromTv, startPaused }: { id: string; start?: string; fromTv: boolean; startPaused: boolean }) {
  // The phone may turn sideways only on this screen.
  useEffect(() => {
    ScreenOrientation.unlockAsync().catch(() => undefined);
    return () => {
      lockPortraitOnPhones();
    };
  }, []);
  // A TV picked from this player is for the video: the music queue stays on the phone (musicCast.ts).
  useEffect(() => {
    videoPlayerOpen(true);
    return () => videoPlayerOpen(false);
  }, []);
  const v = useVideoPlayback({ id, startSeconds: Number(start) || 0, fromTv, startPaused, casting: phoneCasting });
  const p = v.player;
  const insets = useSafeAreaInsets();
  const view = useRef<VideoView>(null);
  const pipSupported = useMemo(() => {
    try {
      return isPictureInPictureSupported();
    } catch {
      return false; // not available on every platform (the web preview, some Android phones)
    }
  }, []);
  const itemData = v.item;
  const dl = v.download;
  const titles = itemData ? videoTitles(itemData) : { title: undefined, subtitle: undefined };
  const [reserve, setReserve] = useState({ bottom: 0, side: 0 });
  const [controlsShown, setControlsShown] = useState(true);
  const { switching, remote, isEpisode, segments: segs } = v;
  const cast = v.casting;
  const local = usePlayerState(p);
  const clock = remote ?? local;
  const art = videoImageUrl(itemData, 'backdrop', 1280) ?? videoImageUrl(itemData, 'poster', 600) ?? dl?.images.backdrop ?? dl?.images.poster;
  const canChooseTracks = useVideoTracks((st) => hasTrackChoices(st));

  const close = () => router.back();
  const waiting = v.waiting;
  // Saved subtitles sit centred above the bottom bar (and above the Next episode card or Skip intro when
  // they show), inside the safe area and clear of a card beside the middle controls.
  const skipUp = isEpisode && switching === null && !reserve.bottom && !reserve.side && !!activeSkip(segs, clock.time);
  // Above the bottom bar while the controls show; near the bottom edge when they're hidden (still above a card or Skip).
  const subtitleBottom = Math.max(insets.bottom, space.md) + (controlsShown || reserve.bottom || skipUp ? BAR + space.sm : space.md) + (reserve.bottom ? reserve.bottom + space.sm : 0) + (skipUp ? touch.button + space.sm : 0);
  const subtitleSide = Math.max(insets.left, insets.right, space.lg) + reserve.side;

  return (
    <View style={styles.screen}>
      <StatusBar hidden />
      {waiting ? (
        <Loading />
      ) : v.failed ? (
        <SafeAreaView style={{ flex: 1 }}>
          <Message
            title="Couldn't play this"
            detail="Check your connection and try again."
            action={
              <View style={{ flexDirection: 'row', gap: space.md }}>
                <Button title="Try again" variant="secondary" loading={v.retrying} onPress={v.retry} />
                <Button title="Close" variant="secondary" onPress={close} />
              </View>
            }
          />
        </SafeAreaView>
      ) : (
        <>
          {cast ? (
            // The casting view: the artwork under castDim (the controls' videoDim adds to it), on black.
            art ? (
              <View style={StyleSheet.absoluteFill} pointerEvents="none">
                <Image source={{ uri: art }} style={StyleSheet.absoluteFill} contentFit="cover" accessible={false} />
                <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.castDim }]} />
              </View>
            ) : null
          ) : (
            <VideoView
              ref={view}
              player={p}
              style={StyleSheet.absoluteFill}
              nativeControls={false}
              contentFit="contain"
              allowsPictureInPicture
              fullscreenOptions={{ enable: false }}
            />
          )}
          <VideoControls
            player={p}
            title={titles.title}
            subtitle={titles.subtitle}
            onClose={close}
            onPictureInPicture={pipSupported ? () => view.current?.startPictureInPicture().catch(() => undefined) : undefined}
            onTracks={canChooseTracks ? () => router.push('/video-tracks') : undefined}
            onNext={isEpisode && v.nextUp ? v.playNext : undefined}
            busy={switching !== null}
            busyLabel={switching ?? undefined}
            remote={remote}
            reserveBottom={reserve.bottom}
            reserveSide={reserve.side}
            onVisibleChange={setControlsShown}
            casting={cast ? { deviceName: cast.deviceName, stopping: cast.stopping, onStop: cast.stop } : undefined}
          />
          {!cast ? <SubtitleOverlay uri={v.overlaySub} player={p} time={local.time} bottom={subtitleBottom} side={subtitleSide} /> : null}
          {/* Hidden while the video moves or switches tracks, so the spinner's reason has the space. */}
          {isEpisode && switching === null ? (
            <VideoUpNext
              time={clock.time}
              duration={clock.duration || v.streamDuration}
              playing={clock.playing}
              segments={segs}
              next={v.nextUp}
              autoplay={v.autoplay}
              onSeek={v.seek}
              onPlayNext={v.playNext}
              onReserve={setReserve}
            />
          ) : null}

        </>
      )}
      {waiting ? (
        <View
          style={[styles.close, { paddingTop: Math.max(insets.top, space.sm), paddingLeft: Math.max(insets.left, space.lg) }]}
          pointerEvents="box-none"
        >
          <IconButton name="chevron-down" label="Close" onPress={close} />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.black },
  // While loading there are no controls yet, so Close stands alone where the controls will put it.
  close: { position: 'absolute', top: 0, left: 0 },
});
