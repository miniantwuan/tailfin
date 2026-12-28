// A poster or still on the TV (DESIGN.md §9): the phone's VideoImage (progress bar, watched mark), the
// focus ring and a 1.06 grow when focused, then the title block (2 lines reserved, so rows line up).
import { forwardRef, useEffect, useRef } from 'react';
import { Animated, Platform, Pressable, StyleSheet, Text, View, type HostInstance } from 'react-native';
import { VideoImage, videoTitles, watchState } from '../../components/VideoTile';
import type { VideoItem } from '../../lib/jellyfin';
import { colors, focus, radius, space, tvType } from '../../lib/theme';
import { Ring, useFocused } from './Focus';

/** Tile widths on the 960×540 canvas: 6–7 posters or 4 stills per row, the next one cut by the edge (§9). */
export const TILE = { poster: 120, still: 190 } as const;

const TITLE_LINES = 2;
const LINE = Math.round(tvType.rowTitle.fontSize * 1.3);
/** Height of the title block under the picture (grids use it to give every row the same height). */
export const TILE_TEXT_HEIGHT = space.md + LINE * TITLE_LINES + Math.round(tvType.label.fontSize * 1.4);

export const TvTile = forwardRef<HostInstance, {
  item: VideoItem;
  shape?: 'poster' | 'still';
  onPress: () => void;
  /** Holding Select (§9: the video menu; everything in it is also on the movie or show page). */
  onLongPress?: () => void;
  /** Default: the row width for its shape (TILE). Grids pass their column width. */
  width?: number;
  preferred?: boolean;
  onFocus?: () => void;
  /** Spoken after the title, e.g. "Resumes playing" (the phone's tile hint). */
  hint?: string;
  /** A short word on the picture, e.g. "Next episode" (Home's Continue watching row). Spoken too. */
  note?: string;
  /** Title lines reserved under the picture. Default 2; Home's top row uses 1 so the next row fits (§9). */
  titleLines?: number;
}>(function TvTile({ item, shape = 'poster', onPress, onLongPress, width = TILE[shape], preferred, onFocus, hint, note, titleLines = TITLE_LINES }, ref) {
  const f = useFocused();
  const scale = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    Animated.timing(scale, { toValue: f.focused ? focus.scale : 1, duration: focus.ms, useNativeDriver: Platform.OS !== 'web' }).start();
  }, [f.focused, scale]);
  const { title, subtitle } = videoTitles(item);
  return (
    <Pressable android_disableSound
      ref={ref}
      onPress={onPress}
      onLongPress={onLongPress}
      hasTVPreferredFocus={preferred}
      onFocus={() => {
        f.onFocus();
        onFocus?.();
      }}
      onBlur={f.onBlur}
      accessibilityRole="button"
      // As on the phone: "Severance, S2 · E3 · Hello, 23 minutes left".
      accessibilityLabel={[note?.split(' · ')[0], title, subtitle, watchState(item)].filter(Boolean).join(', ').replace(/ · /g, ', ')}
      accessibilityHint={hint}
      style={{ width }}
    >
      <Animated.View style={{ transform: [{ scale }] }}>
        <Ring focused={f.focused} radius={radius.md}>
          <View accessible={false} importantForAccessibility="no-hide-descendants">
            <VideoImage item={item} shape={shape} width={width} />
            {note ? (
              <View style={styles.note}>
                <Text style={[tvType.label, { color: colors.text, fontWeight: '700' }]} numberOfLines={1}>
                  {note}
                </Text>
              </View>
            ) : null}
          </View>
        </Ring>
      </Animated.View>
      <View style={[styles.text, { minHeight: LINE * titleLines + Math.round(tvType.label.fontSize * 1.4) }]}>
        <Text style={[tvType.rowTitle, { lineHeight: LINE }]} numberOfLines={titleLines}>
          {title}
        </Text>
        {subtitle ? (
          <Text style={[tvType.label, { color: f.focused ? colors.text : colors.textDim }]} numberOfLines={1}>
            {subtitle}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
});

const styles = StyleSheet.create({
  note: { position: 'absolute', top: space.sm, left: space.sm, maxWidth: '90%', paddingHorizontal: space.sm, paddingVertical: 2, borderRadius: radius.sm, backgroundColor: colors.scrim },
  // Two title lines plus the second line are reserved on the whole block, so rows line up without a gap
  // inside a tile. The grow happens around the image only, so titles never move.
  text: { marginTop: space.md, minHeight: LINE * TITLE_LINES + Math.round(tvType.label.fontSize * 1.4) },
});
