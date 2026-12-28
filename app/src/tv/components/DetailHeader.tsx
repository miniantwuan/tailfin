// Movie and show page header on the TV (DESIGN.md "Watch" and §9): the backdrop at the top right, fading
// into `bg`, with the title (2 lines), the meta line, the action buttons and the overview inside tvSafe.
// Text over the backdrop is always `text`, never `textDim` (§9).
import { Image } from 'expo-image';
import { LinearGradient } from 'expo-linear-gradient';
import { Ionicons } from '@expo/vector-icons';
import { forwardRef, useState, type ReactNode } from 'react';
import { PixelRatio, Pressable, StyleSheet, Text, useWindowDimensions, View, type HostInstance } from 'react-native';
import { videoImageUrl, type VideoItem } from '../../lib/jellyfin';
import { colors, radius, space, tvSafe, tvType } from '../../lib/theme';
import { useFocused } from './Focus';
import { metaLine } from '../../lib/watch';

// On the 960 dp canvas: the backdrop covers the right two thirds; the text column (tvSafe + 552 dp) sits
// on solid `bg`, and the picture only fades in to the right of it (text over a backdrop stays legible).
const BACKDROP_W = 640;
const BACKDROP_H = (BACKDROP_W * 9) / 16;
const COLUMN_W = 600;
const OVERVIEW_LINE = Math.round(tvType.body.fontSize * 1.5);
const OVERVIEW_LINES = 4;
// Until the words are measured (and in the web preview, which can't measure): about what fits in 4 lines.
const OVERVIEW_FITS = 230;

export function DetailHeader({
  item,
  actions,
  note,
  onOverview,
  overviewRef,
}: {
  item: VideoItem;
  actions: ReactNode;
  note?: string;
  /** Opens the whole overview; offered only when it's cut off. */
  onOverview?: () => void;
  overviewRef?: React.Ref<HostInstance>;
}) {
  // §9: images at their size × the pixel ratio, backdrops at most 1920 px wide.
  const uri = videoImageUrl(item, 'backdrop', Math.min(1920, Math.round(BACKDROP_W * PixelRatio.get())));
  const meta = metaLine(item);
  // Where the text column ends and where the picture is fully visible, as fractions across the backdrop.
  const { width: screenW } = useWindowDimensions();
  const solidUntil = Math.min(0.9, Math.max(0, (COLUMN_W - (screenW - BACKDROP_W)) / BACKDROP_W));
  const clearFrom = Math.min(1, solidUntil + 0.3);
  return (
    <View style={styles.wrap}>
      {uri ? (
        <View style={styles.backdrop} accessible={false} importantForAccessibility="no-hide-descendants">
          <Image source={{ uri }} style={StyleSheet.absoluteFill} contentFit="cover" transition={150} />
          <LinearGradient colors={[colors.bg, colors.bg, 'transparent']} locations={[0, solidUntil, clearFrom]} start={{ x: 0, y: 0 }} end={{ x: 1, y: 0 }} style={StyleSheet.absoluteFill} />
          <LinearGradient colors={['transparent', colors.bg]} start={{ x: 0, y: 0.4 }} end={{ x: 0, y: 1 }} style={StyleSheet.absoluteFill} />
        </View>
      ) : null}
      <View style={styles.body}>
        <Text style={tvType.title} numberOfLines={2} accessibilityRole="header">
          {item.Name}
        </Text>
        {meta ? <Text style={[tvType.body, { marginTop: space.xs }]}>{meta}</Text> : null}
        {item.Genres?.length ? <Text style={[tvType.body, { marginTop: space.xs }]}>{item.Genres.slice(0, 3).join(', ')}</Text> : null}
        {/* The page says so in words when it's watched (Mark watched has no other visible result on a TV). */}
        {item.UserData?.Played ? (
          <View style={styles.watched} accessible accessibilityLabel="Watched">
            <Ionicons name="checkmark-circle" size={20} color={colors.text} />
            <Text style={tvType.body}>Watched</Text>
          </View>
        ) : null}
        {/* One row (owner, 2026-12-19): the buttons may run wider than the text column, over the dark left of the backdrop. */}
        <View style={[styles.actions, { width: screenW - tvSafe.horizontal * 2 }]}>{actions}</View>
        {note ? <Text style={[tvType.body, { marginTop: space.md }]}>{note}</Text> : null}
        {item.Overview ? (
          onOverview ? (
            <Overview ref={overviewRef} text={item.Overview} onPress={onOverview} />
          ) : (
            <Text style={[tvType.body, styles.overview]} numberOfLines={OVERVIEW_LINES}>
              {item.Overview}
            </Text>
          )
        ) : null}
      </View>
    </View>
  );
}

/**
 * The overview, 4 lines at most. When it's cut off it is a button that opens it in full (§9), focused like
 * a list row (`text` fill, words in `bg`); when it fits, it's plain words that focus passes by. As on the
 * phone, "cut off" is measured: the words fill all 4 lines.
 */
const Overview = forwardRef<HostInstance, { text: string; onPress: () => void }>(function Overview({ text, onPress }, ref) {
  const f = useFocused();
  const [measured, setMeasured] = useState<boolean | undefined>();
  const cutOff = measured ?? text.length > OVERVIEW_FITS;
  return (
    <Pressable android_disableSound
      ref={ref}
      onPress={onPress}
      disabled={!cutOff}
      focusable={cutOff}
      onFocus={f.onFocus}
      onBlur={f.onBlur}
      accessibilityRole={cutOff ? 'button' : 'text'}
      accessibilityLabel={text}
      accessibilityHint={cutOff ? 'Shows the full description' : undefined}
      // The fill reaches past the words; the words stay on the text column.
      style={{ marginTop: space.lg - space.sm, marginHorizontal: -space.md, padding: space.sm, paddingHorizontal: space.md, borderRadius: radius.md, backgroundColor: f.focused ? colors.text : 'transparent' }}
    >
      <Text style={[tvType.body, { lineHeight: OVERVIEW_LINE, color: f.focused ? colors.bg : colors.text }]} numberOfLines={OVERVIEW_LINES} onTextLayout={(e) => setMeasured(e.nativeEvent.lines.length >= OVERVIEW_LINES)}>
        {text}
      </Text>
    </Pressable>
  );
});

const styles = StyleSheet.create({
  wrap: { minHeight: BACKDROP_H },
  backdrop: { position: 'absolute', top: 0, right: 0, width: BACKDROP_W, height: BACKDROP_H, backgroundColor: colors.surface },
  body: { paddingHorizontal: tvSafe.horizontal, paddingTop: tvSafe.vertical + space.xl, maxWidth: COLUMN_W },
  overview: { marginTop: space.lg, lineHeight: OVERVIEW_LINE },
  watched: { flexDirection: 'row', alignItems: 'center', gap: space.xs, marginTop: space.xs },
  actions: { flexDirection: 'row', alignItems: 'center', gap: space.md, marginTop: space.xl },
});
