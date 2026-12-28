// The player's bottom-right card slot (DESIGN.md Player › "Next episode and Skip intro"): "Skip intro" /
// "Skip recap" while Jellyfin says the picture is in one, then "Next episode" with a countdown once the
// credits start (or 20 s before the end when Jellyfin doesn't know where they are).
import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Platform, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { MediaSegment, VideoItem } from '../lib/jellyfin';
import { colors, radius, space, type } from '../lib/theme';
import { episodeCode } from '../lib/watch';
import { activeSkip, creditsStart } from '../lib/videoSegments';
import { BAR, CONTROLS_ROW_WIDTH } from './VideoControls';
import { Button, TextButton } from './ui';

const COUNTDOWN = 10;
// The rules live in lib (shared with the playback hook and the TV player); re-exported for existing imports.
export { activeSkip, creditsStart } from '../lib/videoSegments';

export function VideoUpNext({
  time,
  duration,
  playing,
  segments,
  next,
  autoplay,
  onSeek,
  onPlayNext,
  onReserve,
}: {
  /** Where the video is (phone or TV), seconds. */
  time: number;
  duration: number;
  playing: boolean;
  segments: MediaSegment[];
  /** The next episode, or null (movie, last episode). */
  next: VideoItem | null | undefined;
  /** The person's Jellyfin setting "Play next episode automatically". */
  autoplay: boolean;
  onSeek: (seconds: number) => void;
  onPlayNext: () => void;
  /** Room the middle block must leave: `bottom` for the full-width card, `side` (each side) for the card beside it. */
  onReserve: (room: { bottom: number; side: number }) => void;
}) {
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const [screenReader, setScreenReader] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState(COUNTDOWN);
  useEffect(() => {
    if (Platform.OS === 'web') return; // the web preview always claims a screen reader
    AccessibilityInfo.isScreenReaderEnabled().then(setScreenReader).catch(() => undefined);
    const sub = AccessibilityInfo.addEventListener('screenReaderChanged', setScreenReader);
    return () => sub.remove();
  }, []);

  const nextFrom = creditsStart(segments, duration);
  const showNext = !!next && !dismissed && duration > 0 && time >= nextFrom;
  // Skip shows for the whole intro or recap, except its last second (the jump would do nothing).
  const skip = showNext ? undefined : activeSkip(segments, time);
  const counting = showNext && autoplay && !screenReader;

  // Back before the credits (a seek): the card can come again, with a fresh countdown.
  useEffect(() => {
    if (time < nextFrom - 1) {
      setDismissed(false);
      setSecondsLeft(COUNTDOWN);
    }
  }, [time, nextFrom]);

  const fire = useRef(onPlayNext);
  fire.current = onPlayNext;
  useEffect(() => {
    if (!counting || !playing) return;
    const t = setInterval(() => setSecondsLeft((n) => Math.max(0, n - 1)), 1000);
    return () => clearInterval(t);
  }, [counting, playing]);
  useEffect(() => {
    if (counting && secondsLeft === 0) fire.current();
  }, [counting, secondsLeft]);

  const episode = next ? [episodeCode(next), next.Name].filter(Boolean).join(' · ') : '';
  const announced = useRef(false);
  useEffect(() => {
    if (showNext && !announced.current) {
      announced.current = true;
      const code = next?.ParentIndexNumber != null && next.IndexNumber != null ? `S${next.ParentIndexNumber} E${next.IndexNumber}` : undefined;
      AccessibilityInfo.announceForAccessibility(['Next episode', code, next?.Name].filter(Boolean).join(', '));
    }
    if (!showNext) announced.current = false;
  }, [showNext, episode]);

  // Beside the middle controls when there's room for the card's content (landscape, tablets);
  // otherwise full width, and the controls move up (onReserve).
  const right = Math.max(insets.right, space.lg);
  const left = Math.max(insets.left, space.lg);
  const besideWidth = width / 2 - CONTROLS_ROW_WIDTH / 2 - space.md - right;
  // Landscape always (there's no height to move the controls up into); upright only on wide screens.
  const beside = width > height || besideWidth >= CONTROLS_ROW_WIDTH;
  const shown = showNext || !!skip;
  // The space to reserve follows from what's shown now (a turn of the phone can't leave a stale one).
  const [measured, setMeasured] = useState(0);
  // Only the Next episode card takes room; Skip intro sits in its corner without moving anything.
  const bottom = showNext && !beside ? measured : 0;
  const side = showNext && beside ? besideWidth + right + space.md : 0;
  useEffect(() => onReserve({ bottom, side }), [bottom, side, onReserve]);
  useEffect(() => () => onReserve({ bottom: 0, side: 0 }), [onReserve]);

  if (!shown) return null;
  const place = { right, left: beside ? undefined : left, bottom: Math.max(insets.bottom, space.md) + BAR };
  return (
    <View style={[styles.slot, place]} pointerEvents="box-none" onLayout={(e) => setMeasured(e.nativeEvent.layout.height)}>
      {showNext ? (
        <View
          style={[styles.card, beside ? { width: besideWidth } : styles.full]}
          accessibilityRole="summary"
        >
          <Text style={type.label}>Next episode</Text>
          <Text style={[type.body, { fontWeight: '700' }]} numberOfLines={1}>
            {episode}
          </Text>
          {counting ? <Text style={[type.small, { color: colors.textDim }]}>Playing in {secondsLeft}</Text> : null}
          <View style={styles.row}>
            <Button title="Play now" icon="play" onPress={onPlayNext} />
            <TextButton title="Watch credits" onPress={() => setDismissed(true)} />
          </View>
        </View>
      ) : skip ? (
        <Button title={skip.type === 'Recap' ? 'Skip recap' : 'Skip intro'} variant="secondary" onPress={() => onSeek(skip.end)} />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  slot: { position: 'absolute', alignItems: 'flex-end' },
  card: { backgroundColor: colors.surface, borderRadius: radius.md, padding: space.md, gap: space.xs },
  full: { width: '100%' },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: space.lg, marginTop: space.sm },
});
