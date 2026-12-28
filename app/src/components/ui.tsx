import { Ionicons } from './Icon';
import { Image } from 'expo-image';
import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { ActivityIndicator, Animated, Platform, Pressable, StyleSheet, Switch, Text, TextInput, View, type TextInputProps, type TextStyle, type ViewStyle } from 'react-native';
import { colors, radius, space, touch, type } from '../lib/theme';

export type IconName = ComponentProps<typeof Ionicons>['name'];

export function Artwork({
  uri,
  size,
  rounded = false,
  style,
  placeholderIcon = 'musical-notes',
  placeholder,
}: {
  uri?: string;
  size: number;
  rounded?: boolean;
  style?: ViewStyle;
  placeholderIcon?: IconName;
  /** Drawn instead of the placeholder icon when there's no image (the DJ picture for a DJ song without art). */
  placeholder?: ReactNode;
}) {
  const [failedUri, setFailedUri] = useState<string | null>(null);
  const showImage = uri && failedUri !== uri;
  return (
    <View
      style={[
        { width: size, height: size, borderRadius: rounded ? size / 2 : radius.md, backgroundColor: colors.surfaceRaised, overflow: 'hidden' },
        style,
      ]}
    >
      {showImage ? (
        <Image source={{ uri }} style={StyleSheet.absoluteFill} contentFit="cover" transition={150} recyclingKey={uri} onError={() => setFailedUri(uri)} />
      ) : placeholder ? (
        placeholder
      ) : (
        <View style={[StyleSheet.absoluteFill, { alignItems: 'center', justifyContent: 'center' }]}>
          <Ionicons name={placeholderIcon} size={size * 0.35} color={colors.textFaint} />
        </View>
      )}
    </View>
  );
}

export function IconButton({
  name,
  onPress,
  size = 24,
  color = colors.text,
  active,
  disabled,
  label,
  selected,
  backed,
}: {
  name: IconName;
  onPress: () => void;
  size?: number;
  color?: string;
  /** On for screen readers only, when the icon's own shape carries the state (the filled thumbs-down). */
  selected?: boolean;
  /** A toggle that's on (Shuffle, Repeat, Lyrics): accent tint, a dot under the icon and `selected` for screen readers. */
  active?: boolean;
  disabled?: boolean;
  label: string;
  /** The icon sits in a round backing (Now Playing's play button): `play` gets the shared optical nudge. */
  backed?: boolean;
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={
        active !== undefined ? { disabled: Boolean(disabled), selected: active } : selected !== undefined ? { disabled: Boolean(disabled), selected } : { disabled: Boolean(disabled) }
      }
      // A real 44×44 box (DESIGN.md §3), so icons side by side never share a tap area.
      style={({ pressed }) => ({
        opacity: disabled ? 0.4 : pressed ? 0.5 : 1,
        minWidth: touch.min,
        minHeight: touch.min,
        alignItems: 'center',
        justifyContent: 'center',
      })}
    >
      <Ionicons name={name} size={size} color={active ? colors.accent : color} style={backed && name === 'play' ? playGlyphStyle(size) : undefined} />
      {/* So "on" isn't shown by colour alone (DESIGN.md §2, §6). Absolute, so the icon doesn't move. */}
      {active && <View style={styles.activeDot} />}
    </Pressable>
  );
}

export function Button({
  title,
  onPress,
  icon,
  variant = 'primary',
  disabled,
  loading,
  style,
  size = 'normal',
  accessibilityHint,
}: {
  /** What happens, when the title doesn't say it ("Starts playing"). */
  accessibilityHint?: string;
  title: string;
  onPress: () => void;
  icon?: IconName;
  variant?: 'primary' | 'secondary' | 'danger';
  /** `small`: row actions such as Approve / Decline (44pt tall, `type.label`). */
  size?: 'normal' | 'small';
  disabled?: boolean;
  loading?: boolean;
  style?: ViewStyle;
}) {
  const bg = variant === 'primary' ? colors.accent : variant === 'danger' ? colors.danger : colors.surfaceRaised;
  const fg = variant === 'secondary' ? colors.text : colors.accentText;
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled || loading}
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled: Boolean(disabled || loading), busy: Boolean(loading) }}
      style={({ pressed }) => [
        styles.button,
        size === 'small' && styles.buttonSmall,
        { backgroundColor: bg, opacity: disabled ? 0.4 : pressed ? 0.8 : 1 },
        style,
      ]}
    >
      {loading ? (
        <ActivityIndicator color={fg} />
      ) : (
        <>
          {icon && <Ionicons name={icon} size={size === 'small' ? 16 : 18} color={fg} />}
          <Text style={{ color: fg, fontWeight: '700', fontSize: size === 'small' ? type.label.fontSize : type.body.fontSize }}>{title}</Text>
        </>
      )}
    </Pressable>
  );
}

export function Loading() {
  return (
    <View style={styles.center}>
      <ActivityIndicator color={colors.accent} size="large" />
    </View>
  );
}

export function Message({
  icon = 'alert-circle-outline',
  title,
  detail,
  action,
  compact = false,
}: {
  icon?: IconName;
  title: string;
  detail?: string;
  action?: ReactNode;
  /** No icon and tighter spacing, for short spaces (DESIGN.md §2). */
  compact?: boolean;
}) {
  return (
    <View style={[styles.center, compact && { flex: 0, padding: space.md }]}>
      {!compact && <Ionicons name={icon} size={40} color={colors.textFaint} />}
      <Text style={[compact ? { ...type.body, fontWeight: '700' } : type.heading, { marginTop: compact ? 0 : space.md, textAlign: 'center' }]}>{title}</Text>
      {detail ? <Text style={[type.label, { marginTop: compact ? space.xs : space.sm, textAlign: 'center' }]}>{detail}</Text> : null}
      {action ? <View style={{ marginTop: compact ? space.md : space.lg }}>{action}</View> : null}
    </View>
  );
}

/** Small text action, e.g. "See all" in a section header. */
export function TextButton({ title, onPress, danger = false, accessibilityLabel }: { title: string; onPress: () => void; danger?: boolean; accessibilityLabel?: string }) {
  return (
    <Pressable onPress={onPress} hitSlop={14} accessibilityRole="button" accessibilityLabel={accessibilityLabel ?? title} style={({ pressed }) => ({ opacity: pressed ? 0.5 : 1 })}>
      <Text style={[type.label, { color: danger ? colors.danger : colors.accent, fontWeight: '600' }]}>{title}</Text>
    </Pressable>
  );
}

/** One choice in a pick-one list (DESIGN.md §2); wrap the list in a `radiogroup`. */
export function RadioRow({ label, checked, onPress }: { label: string; checked: boolean; onPress: () => void }) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="radio"
      accessibilityState={{ checked }}
      accessibilityLabel={label}
      style={({ pressed }) => [fieldStyles.radio, pressed && { opacity: 0.6 }]}
    >
      <Ionicons name={checked ? 'radio-button-on' : 'radio-button-off'} size={22} color={checked ? colors.accent : colors.textDim} />
      <Text style={[type.body, { flex: 1 }]}>{label}</Text>
    </Pressable>
  );
}

/**
 * An on/off setting (DESIGN.md §2 "On/off settings"): the whole row toggles; screen readers hear one
 * switch with its label (the Switch itself is hidden so it isn't read twice).
 */
export function SwitchRow({ label, value, onChange, inCard = false }: { label: string; value: boolean; onChange: (v: boolean) => void; inCard?: boolean }) {
  return (
    <Pressable
      onPress={() => onChange(!value)}
      accessibilityRole="switch"
      accessibilityState={{ checked: value }}
      accessibilityLabel={label}
      // In a Settings card it looks and presses like the rows around it (DESIGN.md §2 "Settings").
      style={({ pressed }) => (inCard ? [settingsStyles.row, pressed && { backgroundColor: colors.surfaceRaised }] : [fieldStyles.radio, pressed && { opacity: 0.6 }])}
    >
      <Text style={[type.body, { flex: 1 }]}>{label}</Text>
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <Switch
          value={value}
          onValueChange={onChange}
          trackColor={{ false: colors.border, true: colors.accent }}
          ios_backgroundColor={colors.border}
          thumbColor={colors.text}
          // The web preview's Switch takes the "on" thumb colour separately (not in RN's types).
          {...({ activeThumbColor: colors.text } as object)}
        />
      </View>
    </Pressable>
  );
}

/**
 * Every thin progress line (DESIGN.md §2 ProgressBar): `accent` on `border`, pill ends, one height. `value` is 0–1.
 * `tone="neutral"` (`textDim`) for shares that aren't progress (Your music taste).
 */
export function ProgressBar({ value, style, tone = 'accent' }: { value: number; style?: ViewStyle; tone?: 'accent' | 'neutral' }) {
  const pct = Math.round(Math.max(0, Math.min(1, value)) * 100);
  return (
    <View style={[styles.progress, style]}>
      <View style={{ width: `${pct}%`, height: '100%', borderRadius: radius.pill, backgroundColor: tone === 'neutral' ? colors.textDim : colors.accent }} />
    </View>
  );
}

/**
 * The `play` glyph's box is centred but its weight isn't: the triangle's centre of mass sits a twelfth of its
 * size left of the middle (measured in the icon font: 0.082). Inside a round backing it is moved right by that
 * much (DESIGN.md §4), so it looks centred: about 2pt at 22pt (the DJ card), 3pt at 34pt (video) and 38pt (Now Playing).
 */
export const PLAY_GLYPH_NUDGE = 1 / 12;
export const playGlyphOffset = (size: number) => size * PLAY_GLYPH_NUDGE;
/** As a shift, not a margin: a margin on a centred glyph only moves it half as far. */
export const playGlyphStyle = (size: number): TextStyle => ({ transform: [{ translateX: playGlyphOffset(size) }] });

const SPOKES = [0, 1, 2, 3, 4, 5, 6, 7];
/** Turns in eight jumps a second, one spoke each, instead of gliding. */
const spokeSteps = (t: number) => Math.min(SPOKES.length - 1, Math.floor(t * SPOKES.length)) / SPOKES.length;

/**
 * The spinner that stands in for play/pause inside a round backing (DESIGN.md §4 "Spinner in a round backing").
 * On iPhone the system spinner sat about 1.5pt up and left of the middle of its own box (owner's screenshot,
 * 2026-12-26), so there it's drawn here: eight fading spokes in a square box, turning one spoke at a time like
 * the system's, which puts its middle exactly on the backing's. Android keeps its system spinner.
 * `large` is 36pt (the video player), otherwise 20pt.
 */
export function BackingSpinner({ color, large, accessibilityLabel }: { color: string; large?: boolean; accessibilityLabel?: string }) {
  const turn = useRef(new Animated.Value(0)).current;
  const drawn = Platform.OS !== 'android';
  useEffect(() => {
    if (!drawn) return;
    const loop = Animated.loop(Animated.timing(turn, { toValue: 1, duration: 1000, easing: spokeSteps, useNativeDriver: Platform.OS !== 'web' }));
    loop.start();
    return () => loop.stop();
  }, [drawn, turn]);
  if (!drawn) return <ActivityIndicator color={color} size={large ? 'large' : 'small'} accessibilityLabel={accessibilityLabel} />;
  const box = large ? 36 : 20;
  const width = large ? 5 : 2.5;
  const length = large ? 11 : 6;
  return (
    <Animated.View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={accessibilityLabel ?? 'Loading'}
      style={{ width: box, height: box, transform: [{ rotate: turn.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] }) }] }}
    >
      {SPOKES.map((i) => (
        // Each spoke is a full-size layer turned about the box's middle, so the eight share one centre.
        <View key={i} style={[StyleSheet.absoluteFill, { alignItems: 'center', transform: [{ rotate: `${i * 45}deg` }] }]}>
          <View style={{ width, height: length, borderRadius: width / 2, backgroundColor: color, opacity: 0.3 + (0.7 * i) / (SPOKES.length - 1) }} />
        </View>
      ))}
    </Animated.View>
  );
}

export function SectionHeader({ title, action }: { title: string; action?: ReactNode }) {
  return (
    <View style={styles.sectionHeader}>
      <Text style={type.heading} accessibilityRole="header">
        {title}
      </Text>
      {action}
    </View>
  );
}

/** Icon with a short label underneath: secondary actions on detail pages (album, artist). */
export function LabeledIcon({
  icon,
  label,
  onPress,
  checked,
  loading,
  spinner,
  disabled,
  accessibilityLabel,
}: {
  icon: IconName;
  label: string;
  /** When the screen reader needs more than the short visible label. */
  accessibilityLabel?: string;
  onPress: () => void;
  /** For toggles (Favorite): shows the active color and tells screen readers it's on. */
  checked?: boolean;
  loading?: boolean;
  /** Shows the spinner but stays tappable (a download in progress: tapping offers Pause / Cancel). */
  spinner?: boolean;
  disabled?: boolean;
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled || loading}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ checked, busy: Boolean(loading), disabled: Boolean(disabled || loading) }}
      hitSlop={8}
      style={({ pressed }) => ({ flex: 1, maxWidth: 96, alignItems: 'center', gap: space.xs, opacity: disabled ? 0.4 : pressed ? 0.5 : 1 })}
    >
      {loading || spinner ? (
        <ActivityIndicator color={colors.textDim} style={{ height: 22 }} />
      ) : (
        <Ionicons name={icon} size={22} color={checked ? colors.accent : colors.textDim} />
      )}
      <Text style={[type.small, { color: checked ? colors.accent : colors.textDim }]} numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );
}

/**
 * `radio`: one of a group where only one can be picked (screen readers say so). `quiet`: for pick-one groups
 * repeated down a long list (Your music taste): the chosen chip is `surfaceRaised` with a `text` outline,
 * bold text and a small tick; the others an outline only. The tick and outline carry the state, not colour.
 * `accessibilityLabel` when the screen reader needs more than the word ("More, one of three").
 */
export function Chip({
  label,
  active,
  onPress,
  radio,
  quiet,
  accessibilityLabel,
}: {
  label: string;
  active?: boolean;
  onPress: () => void;
  radio?: boolean;
  quiet?: boolean;
  accessibilityLabel?: string;
}) {
  const look = quiet
    ? active
      ? { backgroundColor: colors.surfaceRaised, borderColor: colors.text }
      : { backgroundColor: 'transparent', borderColor: colors.border }
    : active
      ? { backgroundColor: colors.accent, borderColor: colors.accent }
      : null;
  const fg = quiet ? (active ? colors.text : colors.textDim) : active ? colors.accentText : colors.text;
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole={radio ? 'radio' : 'button'}
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={radio ? { checked: Boolean(active) } : { selected: Boolean(active) }}
      hitSlop={4}
      style={[styles.chip, look, quiet && styles.chipQuiet]}
    >
      {quiet && active && <Ionicons name="checkmark" size={12} color={colors.text} />}
      <Text style={{ color: fg, fontWeight: quiet && !active ? '500' : quiet ? '700' : '600', fontSize: type.label.fontSize }}>{label}</Text>
    </Pressable>
  );
}

export function formatDuration(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

const styles = StyleSheet.create({
  segmented: { flexDirection: 'row', backgroundColor: colors.surface, borderRadius: radius.pill, padding: space.xs },
  segment: { flex: 1, minHeight: touch.min, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center' },
  button: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space.sm,
    paddingVertical: space.md,
    paddingHorizontal: space.lg,
    borderRadius: radius.pill,
    minHeight: touch.button,
  },
  progress: { height: 3, borderRadius: radius.pill, backgroundColor: colors.border, overflow: 'hidden' },
  activeDot: { position: 'absolute', bottom: space.xs, width: space.xs, height: space.xs, borderRadius: radius.pill, backgroundColor: colors.accent },
  buttonSmall: { minHeight: touch.min, paddingVertical: space.sm, paddingHorizontal: space.md, gap: space.xs },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: space.xl },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: space.lg,
    marginTop: space.xl,
    marginBottom: space.md,
  },
  chip: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    // With hitSlop 4 the tap area reaches 44pt without overlapping the next chip.
    minHeight: 36,
    justifyContent: 'center',
  },
  chipQuiet: { flexDirection: 'row', alignItems: 'center', gap: space.xs },
});

/** Every text box: same fill, border, size and placeholder colour everywhere (DESIGN.md §2). */
export function TextField({
  label,
  hint,
  containerStyle,
  style,
  autoCapitalize = 'none',
  autoCorrect = false,
  onSheet = false,
  ...input
}: TextInputProps & { label?: string; hint?: string; containerStyle?: ViewStyle; onSheet?: boolean }) {
  // The visible label and hint are read as the field's own label and hint, so hide the Texts from
  // screen readers to avoid hearing them twice.
  const hidden = { accessibilityElementsHidden: true, importantForAccessibility: 'no-hide-descendants' as const, 'aria-hidden': true };
  return (
    <View style={containerStyle}>
      {label ? (
        <Text {...hidden} style={[type.label, { marginBottom: space.xs }]}>
          {label}
        </Text>
      ) : null}
      <TextInput
        placeholderTextColor={colors.textFaint}
        autoCapitalize={autoCapitalize}
        autoCorrect={autoCorrect}
        accessibilityLabel={input.accessibilityLabel ?? label}
        accessibilityHint={input.accessibilityHint ?? hint}
        style={[fieldStyles.input, onSheet && { backgroundColor: colors.surfaceRaised }, style]}
        {...input}
      />
      {hint ? (
        <Text {...hidden} style={[type.label, { marginTop: space.sm }]}>
          {hint}
        </Text>
      ) : null}
    </View>
  );
}

/** The heading of a group on a settings or form screen. */
export function FormHeading({ title, style }: { title: string; style?: TextStyle }) {
  return (
    <Text accessibilityRole="header" style={[fieldStyles.heading, style]}>
      {title}
    </Text>
  );
}

const fieldStyles = StyleSheet.create({
  input: {
    backgroundColor: colors.surface,
    color: colors.text,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: space.md,
    paddingVertical: space.md,
    minHeight: touch.min,
    fontSize: type.body.fontSize,
  },
  heading: { ...type.body, fontWeight: '700', marginBottom: space.sm },
  radio: { flexDirection: 'row', alignItems: 'center', gap: space.md, minHeight: touch.min },
});

/**
 * Full-width switch between halves of a screen (DESIGN.md §2 Segmented), e.g. Library's
 * Music | Movies & TV. Screen readers hear a radio group.
 */
export function Segmented<T extends string>({ options, value, onChange, label }: { options: { key: T; label: string }[]; value: T; onChange: (v: T) => void; label: string }) {
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={label} style={styles.segmented}>
      {options.map((o) => {
        const on = o.key === value;
        return (
          <Pressable
            key={o.key}
            onPress={() => onChange(o.key)}
            accessibilityRole="radio"
            accessibilityState={{ checked: on }}
            style={[styles.segment, on && { backgroundColor: colors.surfaceRaised }]}
          >
            <Text style={[type.body, { color: on ? colors.text : colors.textDim, fontWeight: on ? '700' : '500' }]} numberOfLines={1}>
              {o.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/**
 * A group on the Settings screen (DESIGN.md §2 "Settings"): an optional heading, a `surface` card whose rows
 * are separated by hairlines, and an optional note under the card.
 */
export function SettingsGroup({ title, note, children }: { title?: string; note?: string; children: ReactNode }) {
  const rows = (Array.isArray(children) ? children.flat() : [children]).filter(Boolean) as ReactNode[];
  if (rows.length === 0) return null;
  return (
    <View>
      {title ? <FormHeading title={title} /> : null}
      <View style={settingsStyles.card}>
        {rows.map((row, i) => (
          <View key={i}>
            {i > 0 ? <View style={settingsStyles.hairline} /> : null}
            {row}
          </View>
        ))}
      </View>
      {note ? <Text style={[type.label, settingsStyles.note]}>{note}</Text> : null}
    </View>
  );
}

/**
 * One row in a `SettingsGroup`. With `onPress` it opens something: a chevron on the right, or `open-outline`
 * when it leaves the app (`external`). `value` is the current choice, shown before the chevron. `danger` is
 * Sign out: red, no chevron.
 */
export function SettingsRow({
  label,
  value,
  onPress,
  external = false,
  danger = false,
}: {
  label: string;
  value?: string;
  onPress: () => void;
  external?: boolean;
  danger?: boolean;
}) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole={external ? 'link' : 'button'}
      accessibilityLabel={value ? `${label}, ${value}` : label}
      accessibilityHint={external ? 'Opens in your browser' : undefined}
      style={({ pressed }) => [settingsStyles.row, pressed && { backgroundColor: colors.surfaceRaised }]}
    >
      {/* The label wraps before the value is cut short; a long value (an address) keeps to 60% of the row. */}
      <Text style={[type.body, { flex: 1 }, danger && { color: colors.danger }]}>{label}</Text>
      {value ? (
        <Text style={[type.label, { flexShrink: 1, maxWidth: '60%', textAlign: 'right' }]} numberOfLines={1}>
          {value}
        </Text>
      ) : null}
      {danger ? null : <Ionicons name={external ? 'open-outline' : 'chevron-forward'} size={18} color={colors.textFaint} />}
    </Pressable>
  );
}

/** An on/off row in a `SettingsGroup`: `SwitchRow` drawn as one of the card's rows. */
export function SettingsSwitchRow(props: { label: string; value: boolean; onChange: (v: boolean) => void }) {
  return <SwitchRow {...props} inCard />;
}

const settingsStyles = StyleSheet.create({
  card: { backgroundColor: colors.surface, borderRadius: radius.lg, overflow: 'hidden' },
  hairline: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border, marginLeft: space.lg },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: touch.row, paddingHorizontal: space.lg, paddingVertical: space.sm },
  note: { marginTop: space.sm, paddingHorizontal: space.lg },
});
