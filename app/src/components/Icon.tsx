// The app's icons: Ionicons, hidden from screen readers. An icon is a glyph from the icon font, and Android
// merged that character into the label of whatever held it (a tab read as ", Home", a menu row as
// ", Go to album"). Icons here never carry meaning alone: the control that holds one has the words
// (DESIGN.md §6), so every screen imports Ionicons from this file, not from @expo/vector-icons.
import { Ionicons as Glyphs } from '@expo/vector-icons';
import type { ComponentProps } from 'react';

export function Ionicons(props: ComponentProps<typeof Glyphs>) {
  return <Glyphs accessibilityElementsHidden importantForAccessibility="no" {...props} />;
}
