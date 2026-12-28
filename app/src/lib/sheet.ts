// Bottom padding for content in a native formSheet (track menu, video menu, Subtitles & audio), per
// DESIGN.md §3 "Sheet bottom spacing".
//
// iOS: with `sheetAllowedDetents: 'fitToContents'`, react-native-screens measures our content and hands
// that height to a UIKit custom detent (RNSScreen.mm `detentsFromMaxHeights`). UIKit treats a custom
// detent as a height *within the sheet's safe area*, so the sheet always grows by its own bottom safe
// area below our content: the home-indicator zone on edge-attached sheets (iOS 16-18) and the floating
// sheet's bottom margin on iOS 26. Any padding we add sits on top of that band, so on Face ID iPhones we
// add none. Touch ID iPhones have no bottom safe area, so a little padding keeps the last row off the edge.
//
// Android: the sheet reaches the screen's bottom edge and does not reserve the inset, so we add it.
import { Platform, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { space } from './theme';

export function sheetBottomPadding(safeAreaBottom: number): number {
  if (Platform.OS === 'ios') return safeAreaBottom > 0 ? 0 : space.sm;
  return Math.max(space.lg, safeAreaBottom + space.md);
}

/**
 * The tallest an action sheet may be (DESIGN.md §3 Sheets: "action sheets scroll when taller than the
 * screen allows"). With `fitToContents` the sheet grows to its content, but never past the screen's large
 * detent, which starts a little below the top safe area; anything taller would be cut off and unreachable.
 * The sheet caps itself here and scrolls; its header row scrolls with the rows.
 */
const SHEET_TOP_GAP = space.xxl;
export function useSheetMaxHeight(): number {
  const { height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  // On iOS the sheet adds its own bottom safe-area band under our content (see above), so leave room for it.
  const bottomBand = Platform.OS === 'ios' ? insets.bottom : 0;
  return Math.max(0, height - insets.top - SHEET_TOP_GAP - bottomBand);
}
