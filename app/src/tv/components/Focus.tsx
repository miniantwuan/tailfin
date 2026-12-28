// The TV's focusable building blocks (DESIGN.md §9 "Focus"): one look for focus everywhere.
// - Tiles: a 3 dp `text` ring with a 2 dp `bg` gap inside it, and the tile grows to 1.06 (TvTile).
// - Buttons, chips, list and switch rows: filled with `text`, label in `bg`. A primary keeps `accent`
//   and gains the ring. Never hue alone.
// - Disabled controls aren't focusable; the reason shows as text nearby (the caller's job).
// These are TV-only because the phone's Button/Chip/SwitchRow have no focus state; their looks and
// words follow the phone's (§9: shared look, TV focus).
import { Ionicons } from '@expo/vector-icons';
import { forwardRef, useEffect, useImperativeHandle, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View, type HostInstance, type PressableProps, type ViewStyle } from 'react-native';
import type { IconName } from '../../components/ui';
import { colors, focus, radius, space, tvType } from '../../lib/theme';
import { requestFocus } from '../lib/focus';
import { useRemote } from '../lib/remote';

/** Focus state for a Pressable (onFocus/onBlur come from react-native-tvos, and from the keyboard on web). */
export function useFocused() {
  const [focused, setFocused] = useState(false);
  return { focused, onFocus: () => setFocused(true), onBlur: () => setFocused(false) };
}

/**
 * `preferred`: hasTVPreferredFocus, plus an explicit focus request just after mount, in case another view
 * (the button that opened a panel, a screen still leaving) wins the native race. Also what makes the
 * landing focus show in the web preview.
 */
export function usePreferred(ref: React.ForwardedRef<HostInstance>, preferred: boolean | undefined) {
  const own = useRef<HostInstance>(null);
  useImperativeHandle(ref, () => own.current as HostInstance, []);
  // A page that opens at once (no spinner first) is still fading in at 60 ms, and the request can be
  // lost: some pages then opened with More options focused (owner's Shield, 2026-12-19). So it is asked
  // again once the screen has settled, unless the remote has been used since.
  const used = useRef(false);
  useRemote(() => {
    used.current = true;
  });
  useEffect(() => {
    if (!preferred) return;
    used.current = false;
    const again = () => {
      if (!used.current) requestFocus(own.current);
    };
    const timers = [setTimeout(() => requestFocus(own.current), 60), setTimeout(again, 350), setTimeout(again, 700)];
    return () => timers.forEach(clearTimeout);
  }, [preferred]);
  return own;
}

/**
 * The focus ring: `text`, with a `bg` gap between it and what it surrounds. It sits outside the content
 * (negative margin), so content lines up with the text column and nothing moves when focus arrives;
 * the ring may reach into the tvSafe margin (§9: up to 16 dp).
 */
export function Ring({ focused, radius: r, children, style }: { focused: boolean; radius: number; children: ReactNode; style?: ViewStyle }) {
  return (
    <View
      style={[
        {
          borderWidth: focus.ring,
          borderColor: focused ? colors.text : 'transparent',
          borderRadius: r + focus.ring + focus.gap,
          padding: focus.gap,
          margin: -(focus.ring + focus.gap),
        },
        style,
      ]}
    >
      {children}
    </View>
  );
}

type Common = Omit<PressableProps, 'children' | 'style' | 'onFocus' | 'onBlur'> & {
  /** Takes focus when the screen first lands (DESIGN.md §9 "Where focus goes"). */
  preferred?: boolean;
  onFocus?: () => void;
  onBlur?: () => void;
};

export const TvButton = forwardRef<HostInstance, Common & {
  title: string;
  icon?: IconName;
  variant?: 'primary' | 'secondary';
  loading?: boolean;
  style?: ViewStyle;
}>(function TvButton({ title, icon, variant = 'secondary', loading, disabled, preferred, onFocus, onBlur, style, ...rest }, ref) {
  const f = useFocused();
  const own = usePreferred(ref, preferred);
  const primary = variant === 'primary';
  const bg = primary ? colors.accent : f.focused ? colors.text : colors.surfaceRaised;
  const fg = primary ? colors.accentText : f.focused ? colors.bg : colors.text;
  const off = Boolean(disabled || loading);
  return (
    <Ring focused={primary && f.focused} radius={radius.pill} style={style}>
      <Pressable android_disableSound
        ref={own}
        {...rest}
        // Disabled controls aren't focusable (§9). A loading one must stay focusable, so it is not switched
        // off (Android gives no focus to a switched-off view: a page that opened while Play was still
        // loading landed on More options; owner's Shield, 2026-12-19). It just ignores presses.
        disabled={Boolean(disabled)}
        onPress={loading ? undefined : rest.onPress}
        onLongPress={loading ? undefined : rest.onLongPress}
        focusable={!disabled}
        hasTVPreferredFocus={preferred}
        onFocus={() => {
          f.onFocus();
          onFocus?.();
        }}
        onBlur={() => {
          f.onBlur();
          onBlur?.();
        }}
        accessibilityRole="button"
        accessibilityLabel={rest.accessibilityLabel ?? title}
        accessibilityState={{ disabled: off, busy: Boolean(loading) }}
        style={[styles.button, { backgroundColor: bg, opacity: disabled ? 0.4 : 1 }]}
      >
        {loading ? <ActivityIndicator color={fg} /> : icon ? <Ionicons name={icon} size={20} color={fg} /> : null}
        {!loading || title ? <Text style={[tvType.body, { color: fg, fontWeight: '700' }]}>{title}</Text> : null}
      </Pressable>
    </Ring>
  );
});

/** A round icon-only button (an episode row's "More options"): `text` fill when focused, always labelled. */
export const TvIconButton = forwardRef<HostInstance, Common & { icon: IconName; label: string }>(function TvIconButton({ icon, label, preferred, onFocus, onBlur, ...rest }, ref) {
  const f = useFocused();
  const own = usePreferred(ref, preferred);
  return (
    <Pressable android_disableSound
      ref={own}
      {...rest}
      hasTVPreferredFocus={preferred}
      onFocus={() => {
        f.onFocus();
        onFocus?.();
      }}
      onBlur={() => {
        f.onBlur();
        onBlur?.();
      }}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={[styles.icon, { backgroundColor: f.focused ? colors.text : colors.surfaceRaised }]}
    >
      <Ionicons name={icon} size={20} color={f.focused ? colors.bg : colors.text} />
    </Pressable>
  );
});

/** Season chips and similar choices: `accent` when chosen (current state), `text` fill when focused. */
export const TvChip = forwardRef<HostInstance, Common & { label: string; active?: boolean; radio?: boolean }>(function TvChip(
  { label, active, radio, preferred, onFocus, onBlur, ...rest },
  ref,
) {
  const f = useFocused();
  const own = usePreferred(ref, preferred);
  const bg = f.focused ? colors.text : active ? colors.accent : colors.surface;
  const fg = f.focused ? colors.bg : active ? colors.accentText : colors.text;
  return (
    <Pressable android_disableSound
      ref={own}
      {...rest}
      hasTVPreferredFocus={preferred}
      onFocus={() => {
        f.onFocus();
        onFocus?.();
      }}
      onBlur={() => {
        f.onBlur();
        onBlur?.();
      }}
      accessibilityRole={radio ? 'radio' : 'button'}
      accessibilityLabel={label}
      accessibilityState={radio ? { checked: Boolean(active) } : { selected: Boolean(active) }}
      style={[styles.chip, { backgroundColor: bg, borderColor: f.focused ? colors.text : active ? colors.accent : colors.border }]}
    >
      {/* The chosen chip keeps its tick while focused, so the choice never rests on colour alone (§6). */}
      {active ? <Ionicons name="checkmark" size={16} color={fg} /> : null}
      <Text style={[tvType.label, { color: fg, fontWeight: '600' }]}>{label}</Text>
    </Pressable>
  );
});

/**
 * A full-width row (Settings, the Subtitles & audio panel): label, optional detail/warning, and on the
 * right a check (radio), a switch state, or a value. Focused: `text` fill, everything in `bg`.
 */
export const TvRow = forwardRef<HostInstance, Common & {
  label: string;
  detail?: string;
  warning?: string;
  /** Radio rows: the current choice shows a check (in `accent`, or `bg` while focused). */
  checked?: boolean;
  /** Switch rows: "On" / "Off" text plus a drawn switch. */
  switchValue?: boolean;
  /** A value at the right (e.g. the server address). */
  value?: string;
}>(function TvRow({ label, detail, warning, checked, switchValue, value, preferred, onFocus, onBlur, ...rest }, ref) {
  const f = useFocused();
  const own = usePreferred(ref, preferred);
  const fg = f.focused ? colors.bg : colors.text;
  const dim = f.focused ? colors.bg : colors.textDim;
  const isSwitch = switchValue !== undefined;
  const isRadio = checked !== undefined;
  return (
    <Pressable android_disableSound
      ref={own}
      {...rest}
      hasTVPreferredFocus={preferred}
      onFocus={() => {
        f.onFocus();
        onFocus?.();
      }}
      onBlur={() => {
        f.onBlur();
        onBlur?.();
      }}
      accessibilityRole={isSwitch ? 'switch' : isRadio ? 'radio' : 'button'}
      accessibilityState={isSwitch ? { checked: switchValue } : isRadio ? { checked } : undefined}
      accessibilityLabel={rest.accessibilityLabel ?? [label, value, detail, warning].filter(Boolean).join(', ').replace(/ · /g, ', ')}
      style={[styles.row, { backgroundColor: f.focused ? colors.text : 'transparent' }]}
    >
      <View style={{ flex: 1 }}>
        <Text style={[tvType.rowTitle, { color: fg }]} numberOfLines={1}>
          {label}
        </Text>
        {detail ? (
          <Text style={[tvType.label, { color: dim }]} numberOfLines={2}>
            {detail}
          </Text>
        ) : null}
        {warning ? <Text style={[tvType.label, { color: f.focused ? colors.bg : colors.warning }]}>{warning}</Text> : null}
      </View>
      {value ? (
        <Text style={[tvType.label, { color: dim, maxWidth: '50%' }]} numberOfLines={1}>
          {value}
        </Text>
      ) : null}
      {isRadio && checked ? <Ionicons name="checkmark" size={24} color={f.focused ? colors.bg : colors.accent} /> : null}
      {isSwitch ? (
        <View style={styles.switchBox}>
          <Text style={[tvType.label, { color: dim }]}>{switchValue ? 'On' : 'Off'}</Text>
          <View style={[styles.track, { backgroundColor: switchValue ? colors.accent : f.focused ? colors.textDim : colors.border }]}>
            <View style={[styles.knob, { alignSelf: switchValue ? 'flex-end' : 'flex-start' }]} />
          </View>
        </View>
      ) : null}
    </Pressable>
  );
});

const styles = StyleSheet.create({
  button: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space.sm,
    minHeight: 48,
    paddingHorizontal: space.xl,
    borderRadius: radius.pill,
  },
  chip: { flexDirection: 'row', alignItems: 'center', gap: space.xs, minHeight: 40, paddingHorizontal: space.lg, justifyContent: 'center', borderRadius: radius.pill, borderWidth: 1 },
  icon: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center', borderRadius: radius.pill },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.lg, minHeight: 56, paddingHorizontal: space.lg, paddingVertical: space.sm, borderRadius: radius.md },
  switchBox: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  track: { width: 44, height: 24, borderRadius: radius.pill, padding: 3, justifyContent: 'center' },
  knob: { width: 18, height: 18, borderRadius: radius.pill, backgroundColor: colors.text },
});
