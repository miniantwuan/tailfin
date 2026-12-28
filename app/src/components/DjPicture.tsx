import { Image } from 'expo-image';
import { View, type ViewStyle } from 'react-native';
import { colors, radius } from '../lib/theme';

// Exported from docs/brand/dj-alien-record*.svg by tools/ui-preview/export-dj-art.cjs (square, full-bleed
// tiles at @1x/@2x/@3x). Full art (with grooves) from 64pt up; the small art below that, with its own
// 24pt export so the source-line mark stays crisp.
const FULL = require('../../assets/dj/dj-record.png');
const SMALL = require('../../assets/dj/dj-record-small.png');
const MARK = require('../../assets/dj/dj-record-mark.png');

/**
 * The DJ's picture, the Alien record (DESIGN.md §2 "DJ picture"): art, not an icon. Never tinted, hidden
 * from screen readers (the control around it carries the label), clipped like any `Artwork`: `radius.md`,
 * or `radius.sm` below 32pt.
 */
export function DjPicture({ size, style }: { size: number; style?: ViewStyle }) {
  const source = size >= 64 ? FULL : size <= 24 ? MARK : SMALL;
  return (
    <View
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[{ width: size, height: size, borderRadius: size < 32 ? radius.sm : radius.md, overflow: 'hidden', backgroundColor: colors.surfaceRaised }, style]}
    >
      <Image source={source} style={{ width: size, height: size }} contentFit="cover" />
    </View>
  );
}
