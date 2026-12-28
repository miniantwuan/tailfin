// A square (or, for an artist, round) music tile on the TV (DESIGN.md §9 "Music"): album, artist, playlist,
// mix, genre or song. The same focus look as a poster (ring + 1.06 grow around the picture only), then
// the title block with two lines reserved, so rows line up.
import { forwardRef, useEffect, useRef, type ReactNode } from 'react';
import { Animated, PixelRatio, Platform, Pressable, StyleSheet, Text, View, type HostInstance } from 'react-native';
import { Artwork, type IconName } from '../../components/ui';
import { colors, focus, radius, space, tvType } from '../../lib/theme';
import { useNoteFocus } from '../lib/returnFocus';
import { Ring, useFocused, usePreferred } from './Focus';

/** Tile width in a row on the 960×540 canvas: 6 across with the next one cut by the edge (§9). */
export const MUSIC_TILE = 128;

const LINE = Math.round(tvType.rowTitle.fontSize * 1.3);
const LABEL_LINE = Math.round(tvType.label.fontSize * 1.4);
const TITLE_LINES = 2;
/** Height of the words under the picture (two title lines reserved, as on posters, then one second line). */
export const MUSIC_TILE_TEXT = space.md + LINE * TITLE_LINES + LABEL_LINE;

/** Pictures are asked for at their size × the screen's pixel ratio (§9), in steps so the cache is shared. */
export const artPx = (dp: number) => Math.min(1000, Math.ceil((dp * PixelRatio.get()) / 100) * 100);

export const MusicTile = forwardRef<HostInstance, {
  title: string;
  subtitle?: string;
  /** The picture's address, or `art` to draw something else (a mix's collage, the DJ picture). */
  uri?: string;
  art?: ReactNode;
  round?: boolean;
  placeholderIcon?: IconName;
  width?: number;
  onPress: () => void;
  preferred?: boolean;
  onFocus?: () => void;
  /** Spoken instead of "title, subtitle". */
  label?: string;
  hint?: string;
  /** Title lines reserved. Default 2; Home's "Jump into music" uses 1 (short names) so the row fits (§9). */
  titleLines?: number;
}>(function MusicTile({ title, subtitle, uri, art, round, placeholderIcon, width = MUSIC_TILE, onPress, preferred, onFocus, label, hint, titleLines = TITLE_LINES }, ref) {
  const f = useFocused();
  // Landing focus is asked for again once the screen has settled, like the TV's buttons (Focus.tsx).
  const own = usePreferred(ref, preferred);
  const note = useNoteFocus();
  const scale = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    Animated.timing(scale, { toValue: f.focused ? focus.scale : 1, duration: focus.ms, useNativeDriver: Platform.OS !== 'web' }).start();
  }, [f.focused, scale]);
  return (
    <Pressable
      android_disableSound
      ref={own}
      onPress={onPress}
      hasTVPreferredFocus={preferred}
      onFocus={() => {
        f.onFocus();
        note(own.current);
        onFocus?.();
      }}
      onBlur={f.onBlur}
      accessibilityRole="button"
      accessibilityLabel={label ?? [title, subtitle].filter(Boolean).join(', ')}
      accessibilityHint={hint}
      style={{ width }}
    >
      <Animated.View style={{ transform: [{ scale }] }}>
        <Ring focused={f.focused} radius={round ? width / 2 : radius.md}>
          <View accessible={false} importantForAccessibility="no-hide-descendants">
            {art ?? <Artwork uri={uri} size={width} rounded={round} placeholderIcon={placeholderIcon} />}
          </View>
        </Ring>
      </Animated.View>
      <View style={[styles.text, { minHeight: LINE * titleLines + LABEL_LINE }]}>
        <Text style={[tvType.rowTitle, { lineHeight: LINE, textAlign: round ? 'center' : 'left' }]} numberOfLines={titleLines}>
          {title}
        </Text>
        {subtitle ? (
          <Text style={[tvType.label, { lineHeight: LABEL_LINE, color: f.focused ? colors.text : colors.textDim, textAlign: round ? 'center' : 'left' }]} numberOfLines={1}>
            {subtitle}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
});

const styles = StyleSheet.create({
  text: { marginTop: space.md, minHeight: LINE * TITLE_LINES + LABEL_LINE },
});
