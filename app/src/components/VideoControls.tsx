// Twuanflix's own video controls (DESIGN.md "Watch" › Player): they show and hide together, so
// nothing (like a Close button) is left floating over the picture.
import { MaterialIcons } from '@expo/vector-icons';
import { Ionicons } from './Icon';
import Slider from '@react-native-community/slider';
import { LinearGradient } from 'expo-linear-gradient';
import type { VideoPlayer } from 'expo-video';
import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, Platform, Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { colors, radius, space, touch, type } from '../lib/theme';
import { clock } from '../lib/watch';
import { PlayOnTvButton } from './PlayOnTvButton';
import { SliderForScreenReaders } from './SeekBar';
import { BackingSpinner, Button, IconButton, playGlyphStyle } from './ui';

const HIDE_AFTER_MS = 3000;
const SKIP = 10;
// Height of the top bar's row and the bottom slider row (44pt targets plus their gradient padding).
export const BAR = touch.min + space.xl;
// The middle row's boxes (DESIGN allows these sizes as exceptions) and its total width, so the
// next-episode card can keep beside it.
const SKIP_BOX = 56;
const PLAY_BOX = 64;
export const CONTROLS_ROW_WIDTH = SKIP_BOX * 2 + PLAY_BOX + space.xxl * 2;

/** What the controls drive: the phone's player, or the TV while casting. */
export interface Transport {
  playing: boolean;
  loading: boolean;
  time: number;
  duration: number;
  play(): void;
  pause(): void;
  seek(seconds: number): void;
}

/** The phone player's play state, position and length, kept current from its events. */
export function usePlayerState(p: VideoPlayer) {
  const [playing, setPlaying] = useState(p.playing);
  const [loading, setLoading] = useState(p.status === 'loading' || p.status === 'idle');
  const [time, setTime] = useState(p.currentTime);
  const [duration, setDuration] = useState(p.duration);
  useEffect(() => {
    const subs = [
      p.addListener('playingChange', ({ isPlaying }) => {
        setPlaying(isPlaying);
      }),
      p.addListener('statusChange', ({ status }) => setLoading(status === 'loading' || status === 'idle')),
      p.addListener('timeUpdate', ({ currentTime }) => {
        setTime(currentTime);
        if (p.duration > 0) setDuration(p.duration);
      }),
      p.addListener('sourceLoad', ({ duration: d }) => d > 0 && setDuration(d)),
    ];
    return () => subs.forEach((s) => s.remove());
  }, [p]);
  return { playing, loading, time, duration };
}

export function VideoControls({
  player: p,
  title,
  subtitle,
  onClose,
  onPictureInPicture,
  onTracks,
  onNext,
  busy = false,
  busyLabel,
  remote,
  casting,
  reserveBottom = 0,
  reserveSide = 0,
  onVisibleChange,
}: {
  player: VideoPlayer;
  title?: string;
  subtitle?: string;
  onClose: () => void;
  /** Present only when the phone supports picture in picture. */
  onPictureInPicture?: () => void;
  /** Present when there are subtitles or more than one audio track. */
  onTracks?: () => void;
  /** Present for an episode that has a next one: moves on to it. */
  onNext?: () => void;
  /** Switching tracks: spinner in place of play/pause, controls up, play/seek/tracks disabled. */
  busy?: boolean;
  /** What the spinner says while busy ("Switching audio", "Moving to Living Room TV"). */
  busyLabel?: string;
  /** While casting: the TV's state and controls, used in place of the phone's player. */
  remote?: Transport;
  /** While casting: the casting view ("Playing on <TV name>", Stop casting). */
  casting?: { deviceName: string; onStop: () => void; stopping?: boolean };
  /** Height of the next-episode card when it sits full width under the middle block (which moves up for it). */
  reserveBottom?: number;
  /** Width the next-episode card takes on each side of the middle block when it sits beside it. */
  reserveSide?: number;
  /** Told when the controls show or hide (drawn subtitles sit lower while they're hidden). */
  onVisibleChange?: (visible: boolean) => void;
}) {
  const insets = useSafeAreaInsets();
  const local = usePlayerState(p);
  const { playing, loading, time, duration } = remote ?? local;
  const { width, height } = useWindowDimensions();
  const landscape = width > height;
  const [shown, setShown] = useState(true);
  const [screenReader, setScreenReader] = useState(false);
  const [dragging, setDragging] = useState<number | null>(null);
  const opacity = useRef(new Animated.Value(1)).current;
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    // The web preview always claims a screen reader is on, which would keep the controls up for good.
    if (Platform.OS === 'web') return;
    AccessibilityInfo.isScreenReaderEnabled().then(setScreenReader).catch(() => undefined);
    const sub = AccessibilityInfo.addEventListener('screenReaderChanged', setScreenReader);
    return () => sub.remove();
  }, []);

  // While casting there's no picture to uncover, so the controls stay up.
  const mustShow = !playing || loading || busy || !!casting || screenReader || dragging !== null;
  const visible = shown || mustShow;
  useEffect(() => {
    onVisibleChange?.(visible);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  // Fade out 3 s after the last touch while playing.
  const poke = () => {
    clearTimeout(hideTimer.current);
    setShown(true);
    hideTimer.current = setTimeout(() => setShown(false), HIDE_AFTER_MS);
  };
  useEffect(() => {
    if (!mustShow) poke();
    return () => clearTimeout(hideTimer.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mustShow]);
  useEffect(() => {
    Animated.timing(opacity, { toValue: visible ? 1 : 0, duration: 200, useNativeDriver: true }).start();
  }, [visible, opacity]);

  const act = (fn: () => void) => () => {
    fn();
    poke();
  };
  // (At the end the player screen closes itself, so there's no "play again" state here.)
  const sliderOff = busy || !(duration > 0);
  const seek = (to: number) => (remote ? remote.seek(to) : (p.currentTime = to));
  const toggle = () => (remote ? (playing ? remote.pause() : remote.play()) : playing ? p.pause() : p.play());
  const skip = (by: number) => {
    const from = remote ? remote.time : p.currentTime;
    seek(Math.max(0, Math.min(from + by, duration || Infinity)));
    setDragging(null);
  };
  const shownTime = dragging ?? time;
  const left = Math.max(0, duration - shownTime);
  const pad = { paddingLeft: Math.max(insets.left, space.lg), paddingRight: Math.max(insets.right, space.lg) };

  return (
    <View style={StyleSheet.absoluteFill}>
      {/* A tap on the picture shows or hides the controls. */}
      <Pressable
        style={StyleSheet.absoluteFill}
        onPress={() => (visible && !mustShow ? (clearTimeout(hideTimer.current), setShown(false)) : poke())}
        accessible={false}
      />
      <Animated.View style={[StyleSheet.absoluteFill, { opacity }]} pointerEvents={visible ? 'box-none' : 'none'}>
        {/* Dims the whole picture while the controls show, so they read over bright scenes. */}
        <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.videoDim }]} pointerEvents="none" />
        {/* Top: Close, title, Next episode, subtitles & audio, Play on TV, picture in picture */}
        <LinearGradient colors={[colors.scrim, colors.scrim, 'transparent']} locations={[0, 0.7, 1]} style={[styles.top, pad, { paddingTop: Math.max(insets.top, space.sm) }]}>
          <IconButton name="chevron-down" label="Close" onPress={onClose} />
          <View style={{ flex: 1, marginLeft: space.xs }}>
            {title ? (
              <Text style={[type.body, { fontWeight: '700' }]} numberOfLines={1}>
                {title}
              </Text>
            ) : null}
            {subtitle ? (
              <Text style={[type.label, { color: colors.text, opacity: 0.8 }]} numberOfLines={1}>
                {subtitle}
              </Text>
            ) : null}
          </View>
          {/* At any point in an episode that has a next one (DESIGN.md Player › "Next episode button"). */}
          {onNext && <IconButton name="play-skip-forward" label="Next episode" disabled={busy} onPress={act(onNext)} />}
          {onTracks && <IconButton name="chatbubble-ellipses-outline" label="Subtitles and audio" disabled={busy} onPress={act(onTracks)} />}
          {/* AirPlay and Chromecast in one button and picker (it also starts looking for Chromecasts). */}
          <PlayOnTvButton player={p} onStopCasting={casting?.onStop} onPress={poke} />
          {onPictureInPicture && !casting && (
            <Pressable
              onPress={act(onPictureInPicture)}
              accessibilityRole="button"
              accessibilityLabel="Picture in picture"
              style={({ pressed }) => [styles.iconBox, { opacity: pressed ? 0.5 : 1 }]}
            >
              <MaterialIcons name="picture-in-picture-alt" size={24} color={colors.text} />
            </Pressable>
          )}
        </LinearGradient>

        {/* Middle: back 10 s, play/pause, forward 10 s (casting: "Playing on <TV>" above, Stop casting below) */}
        {/* Kept clear of the top and bottom bars, so large text or landscape never overlaps them. */}
        <View
          style={[
            styles.middle,
            casting || reserveBottom
              ? { paddingTop: Math.max(insets.top, space.sm) + BAR, paddingBottom: Math.max(insets.bottom, space.md) + BAR + (reserveBottom ? reserveBottom + space.md : 0) }
              : null,
            // The next-episode card sits on the right: the whole block centres in the space left of it.
            reserveSide ? { paddingRight: reserveSide } : null,
          ]}
          pointerEvents="box-none"
        >
          {casting ? (
            <Text
              style={[type.heading, styles.castingTitle, pad]}
              numberOfLines={landscape ? 1 : 2}
              accessibilityRole="header"
            >
              Playing on {casting.deviceName}
            </Text>
          ) : null}
          <View style={styles.controlsRow} pointerEvents="box-none">
            <SkipButton icon="replay-10" label={`Back ${SKIP} seconds`} disabled={busy} onPress={act(() => skip(-SKIP))} />
            <View style={styles.playBacking}>
              {loading || busy ? (
                // Its own centred layer, so the spinner sits exactly in the middle of the backing both ways.
                <View style={[StyleSheet.absoluteFill, styles.center]}>
                  <BackingSpinner color={colors.text} large accessibilityLabel={busy ? (busyLabel ?? 'Loading') : casting ? `Loading on ${casting.deviceName}` : 'Loading'} />
                </View>
              ) : (
                <Pressable
                  onPress={act(toggle)}
                  accessibilityRole="button"
                  accessibilityLabel={playing ? 'Pause' : 'Play'}
                  style={({ pressed }) => [StyleSheet.absoluteFill, styles.center, { opacity: pressed ? 0.6 : 1 }]}
                >
                  <IconGlyph name={playing ? 'pause' : 'play'} />
                </Pressable>
              )}
            </View>
            <SkipButton icon="forward-10" label={`Forward ${SKIP} seconds`} disabled={busy} onPress={act(() => skip(SKIP))} />
          </View>
          {/* Says why, visibly (DESIGN.md §4), as a line under the controls (the spinner already says it to screen readers). */}
          {/* While casting the line's space is always kept, so the controls don't jump when it appears; a spinner
              there is never left without words ("Loading on <TV>" once "Moving to <TV>" is over). */}
          {(busy && busyLabel) || casting ? (
            <Text style={[styles.busyLabel, pad]} numberOfLines={2} accessibilityElementsHidden importantForAccessibility="no">
              {busy && busyLabel ? busyLabel : loading ? `Loading on ${casting?.deviceName ?? 'your TV'}` : ' '}
            </Text>
          ) : null}
          {casting ? <Button title="Stop casting" variant="secondary" loading={casting.stopping} disabled={busy} onPress={casting.onStop} /> : null}
        </View>

        {/* Bottom: elapsed, slider, time left */}
        <LinearGradient colors={['transparent', colors.scrim, colors.scrim]} locations={[0, 0.3, 1]} style={[styles.bottom, pad, { paddingBottom: Math.max(insets.bottom, space.md) }]}>
          {/* The times are in the slider's spoken value, so screen readers skip them here. */}
          <Text style={[styles.time, sliderOff && styles.off]} accessibilityElementsHidden importantForAccessibility="no">
            {clock(shownTime)}
          </Text>
          <SliderForScreenReaders
            style={{ flex: 1 }}
            label="Video position"
            value={`${clock(shownTime)} of ${clock(duration)}`}
            disabled={sliderOff}
            onStep={(by) => {
              seek(Math.min(Math.max(0, shownTime + by), duration));
              poke();
            }}
          >
          <Slider
            style={{ height: touch.min, opacity: sliderOff ? 0.4 : 1 }}
            minimumValue={0}
            maximumValue={duration > 0 ? duration : 1}
            value={shownTime}
            disabled={sliderOff}
            tapToSeek={false}
            minimumTrackTintColor={colors.text}
            maximumTrackTintColor={colors.border}
            thumbTintColor={colors.text}
            onSlidingStart={(v) => {
              clearTimeout(hideTimer.current);
              setDragging(v);
            }}
            onValueChange={(v) => dragging !== null && setDragging(v)}
            onSlidingComplete={(v) => {
              seek(v);
              setDragging(null);
              poke();
            }}
          />
          </SliderForScreenReaders>
          <Text style={[styles.time, sliderOff && styles.off]} accessibilityElementsHidden importantForAccessibility="no">
            {'\u2212'}
            {clock(left)}
          </Text>
        </LinearGradient>
      </Animated.View>
    </View>
  );
}

function SkipButton({ icon, label, onPress, disabled }: { icon: 'replay-10' | 'forward-10'; label: string; onPress: () => void; disabled?: boolean }) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: Boolean(disabled) }}
      style={({ pressed }) => [styles.skip, { opacity: disabled ? 0.4 : pressed ? 0.5 : 1 }]}
    >
      <MaterialIcons name={icon} size={36} color={colors.text} />
    </Pressable>
  );
}

const PLAY_GLYPH = 34;

function IconGlyph({ name }: { name: 'play' | 'pause' }) {
  // Plain glyph inside the round backing; the Pressable around it is the button.
  return <Ionicons name={name} size={PLAY_GLYPH} color={colors.text} style={name === 'play' ? playGlyphStyle(PLAY_GLYPH) : undefined} />;
}

const styles = StyleSheet.create({
  top: { position: 'absolute', top: 0, left: 0, right: 0, flexDirection: 'row', alignItems: 'center', paddingBottom: space.xl },
  middle: { position: 'absolute', top: 0, bottom: 0, left: 0, right: 0, alignItems: 'center', justifyContent: 'center', gap: space.xl },
  controlsRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: space.xxl },
  castingTitle: { textAlign: 'center' },
  playBacking: { width: PLAY_BOX, height: PLAY_BOX, borderRadius: radius.pill, backgroundColor: colors.scrim, alignItems: 'center', justifyContent: 'center' },
  busyLabel: { ...type.label, color: colors.text, textAlign: 'center' },
  center: { alignItems: 'center', justifyContent: 'center' },
  bottom: { position: 'absolute', bottom: 0, left: 0, right: 0, flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingTop: space.xl },
  time: { ...type.small, color: colors.text, fontVariant: ['tabular-nums'], minWidth: 44, textAlign: 'center' },
  off: { opacity: 0.4 },
  skip: { width: SKIP_BOX, height: SKIP_BOX, alignItems: 'center', justifyContent: 'center' },
  iconBox: { width: touch.min, height: touch.min, alignItems: 'center', justifyContent: 'center' },
});
