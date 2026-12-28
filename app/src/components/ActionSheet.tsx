// The frame every action sheet shares (track menu, artist menu, video menu): a header row, then rows, in one
// scroll view that scrolls when the sheet would be taller than the screen allows (DESIGN.md §3 Sheets).
//
// The scroll view is the root of the sheet, with no view around it and nothing above it, the same shape as
// the Subtitles & audio and Play on TV sheets. It must stay that way. On iOS, react-native-screens looks
// for a scroll view inside a formSheet and gives it a frame of its own (RNSScreen.mm
// `applyFrameCorrectionForDescendantScrollView`, RNSScreenContentWrapper.mm
// `coerceChildScrollViewComponentSizeToSize`). Only a scroll view that is the sheet's first child keeps
// its place. Two other layouts have failed on an iPhone:
// - under a header, as its sibling: the rows were drawn over the header (2026-12-19);
// - as the first child of a wrapping view, with the header as a sticky child: the whole content was
//   pushed down by the sheet's height, leaving the sheet empty (2026-12-25).
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { ScrollView, StyleSheet, View, type ScrollViewInstance } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { sheetBottomPadding, useSheetMaxHeight } from '../lib/sheet';
import { colors, readableColumn, space } from '../lib/theme';

export function ActionSheet({
  header,
  children,
  overlay,
  keyboardShouldPersistTaps,
  resetKey,
}: {
  /** Artwork, title and meta; laid out in a row. */
  header: ReactNode;
  /** The rows. */
  children: ReactNode;
  /** Drawn over the sheet, outside the scrolling rows (the sheet's Toast host). */
  overlay?: ReactNode;
  keyboardShouldPersistTaps?: 'handled';
  /** Changes when the rows are swapped for another list (Add to playlist…, Sleep timer), so the new list starts at its top. */
  resetKey?: string;
}) {
  const insets = useSafeAreaInsets();
  const maxHeight = useSheetMaxHeight();
  // Scrolled back rather than remounted: the native sheet keeps hold of its scroll view.
  const scroll = useRef<ScrollViewInstance>(null);
  useLayoutEffect(() => {
    scroll.current?.scrollTo({ y: 0, animated: false });
  }, [resetKey]);
  return (
    <>
      <ScrollView
        ref={scroll}
        style={[styles.sheet, { maxHeight }]}
        contentContainerStyle={{ paddingBottom: sheetBottomPadding(insets.bottom) }}
        bounces={false}
        keyboardShouldPersistTaps={keyboardShouldPersistTaps}
      >
        <View style={styles.header}>{header}</View>
        <View style={styles.rows}>{children}</View>
      </ScrollView>
      {overlay}
    </>
  );
}

const styles = StyleSheet.create({
  sheet: { backgroundColor: colors.surface, flexGrow: 0 },
  // Header and rows keep to the centred column on a wide screen (DESIGN.md §3 "Wide screens").
  header: {
    ...readableColumn,
    flexDirection: 'row',
    gap: space.md,
    alignItems: 'center',
    paddingTop: space.lg,
    paddingHorizontal: space.lg,
    paddingBottom: space.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  rows: { ...readableColumn, paddingTop: space.sm },
});
