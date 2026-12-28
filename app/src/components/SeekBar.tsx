import Slider from '@react-native-community/slider';
import { useRef, useState } from 'react';
import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { player, usePlayer } from '../lib/player';
import { colors, space, touch, type } from '../lib/theme';
import { formatDuration } from './ui';

/**
 * Song position, using the phone's own system slider (UISlider / Android SeekBar).
 * The system tracks the finger even when it drifts above or below the bar, and
 * sorts out conflicts with swipe-down-to-close itself, which a hand-built bar
 * couldn't do reliably. Screen readers go through SliderForScreenReaders (see there).
 */
export function SeekBar({ onDragChange }: { onDragChange?: (dragging: boolean) => void } = {}) {
  const position = usePlayer((s) => s.position);
  const duration = usePlayer((s) => s.duration);
  // While dragging, show the finger's position instead of the playing position.
  const [dragging, setDragging] = useState<number | null>(null);
  const isDragging = useRef(false);

  const shown = dragging ?? position;
  const disabled = !(duration > 0);
  return (
    <SliderForScreenReaders
      label="Song position"
      value={`${formatDuration(shown)} of ${formatDuration(duration)}`}
      disabled={disabled}
      onStep={(by) => player.seek(Math.min(Math.max(0, position + by), duration))}
      style={disabled ? styles.disabled : undefined}
    >
      <Slider
        style={styles.slider}
        minimumValue={0}
        maximumValue={duration > 0 ? duration : 1}
        value={shown}
        disabled={disabled}
        tapToSeek={false}
        minimumTrackTintColor={colors.text}
        maximumTrackTintColor={colors.border}
        thumbTintColor={colors.text}
        onSlidingStart={(v) => {
          isDragging.current = true;
          setDragging(v);
          onDragChange?.(true);
        }}
        onValueChange={(v) => {
          if (isDragging.current) setDragging(v);
        }}
        onSlidingComplete={(v) => {
          isDragging.current = false;
          player.seek(v);
          setDragging(null);
          onDragChange?.(false);
        }}
      />
      <View style={styles.times}>
        <Text style={styles.time}>{formatDuration(shown)}</Text>
        <Text style={styles.time}>{'\u2212'}{formatDuration(Math.max(0, duration - shown))}</Text>
      </View>
    </SliderForScreenReaders>
  );
}

/** Seconds a screen-reader swipe up or down moves a position slider (DESIGN.md §2 SeekBar). */
export const SCREEN_READER_STEP = 15;

/**
 * Wraps a system slider for VoiceOver / TalkBack: the native slider only reports finger drags
 * (sliding start/complete), so its own screen-reader adjustments never seek. This wrapper is the one
 * "adjustable" element instead, with the label and "x of y" value; swipes call onStep(±15 s).
 */
export function SliderForScreenReaders({
  label,
  value,
  disabled,
  onStep,
  style,
  children,
}: {
  label: string;
  value: string;
  disabled?: boolean;
  onStep: (bySeconds: number) => void;
  style?: StyleProp<ViewStyle>;
  children: React.ReactNode;
}) {
  return (
    <View
      style={style}
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={label}
      accessibilityValue={{ text: value }}
      accessibilityState={{ disabled: !!disabled }}
      accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
      onAccessibilityAction={(e) => {
        if (disabled) return;
        if (e.nativeEvent.actionName === 'increment') onStep(SCREEN_READER_STEP);
        else if (e.nativeEvent.actionName === 'decrement') onStep(-SCREEN_READER_STEP);
      }}
    >
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        {children}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  // Lines the system thumb up with the screen's side margin.
  slider: { height: touch.min, marginHorizontal: -space.xs },
  disabled: { opacity: 0.4 },
  times: { flexDirection: 'row', justifyContent: 'space-between' },
  time: { ...type.small, color: colors.textDim, fontVariant: ['tabular-nums'] },
});
