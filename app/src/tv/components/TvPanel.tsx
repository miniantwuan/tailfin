// A panel at the right of the screen (DESIGN.md §9: `surface`, inside tvSafe), over the page or the
// picture. Focus stays inside it while it's open; Back closes it with no change. Used by Subtitles &
// audio and the full description. With `anchor` it is a small popup beside the control that opened it
// instead (the video menu: one or two actions don't need a whole panel; owner, 2026-12-19).
import { useEffect, useState, type ReactNode } from 'react';
import { BackHandler, StyleSheet, Text, useWindowDimensions, View, type HostInstance } from 'react-native';
import { colors, radius, space, tvSafe, tvType } from '../../lib/theme';
import { FocusGuide } from './TvShelf';

const POPUP_W = 340;

export function TvPanel({
  title,
  note,
  onClose,
  width = 360,
  anchor,
  children,
}: {
  title: string;
  /** One line under the title. */
  note?: string;
  onClose: () => void;
  width?: number;
  /** The control that opened it: the panel becomes a popup next to it. */
  anchor?: HostInstance | null;
  children: ReactNode;
}) {
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      onClose();
      return true;
    });
    return () => sub.remove();
  }, [onClose]);
  const screen = useWindowDimensions();
  const [at, setAt] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [height, setHeight] = useState(0);
  useEffect(() => {
    if (!anchor || typeof anchor.measureInWindow !== 'function') return;
    anchor.measureInWindow((x, y, w, h) => setAt({ x, y, w, h }));
  }, [anchor]);
  const heading = (
    <>
      <Text style={anchor ? tvType.rowTitle : tvType.heading} numberOfLines={2} accessibilityRole="header">
        {title}
      </Text>
      {note ? (
        <Text style={[tvType.label, { marginTop: space.xs }]} numberOfLines={2}>
          {note}
        </Text>
      ) : null}
    </>
  );
  if (anchor) {
    // Right of the opener when there's room. Otherwise under a wide button (More options), or left of a
    // small one or a poster. Always inside tvSafe.
    const minX = tvSafe.horizontal;
    const maxX = screen.width - tvSafe.horizontal - POPUP_W;
    const maxY = screen.height - tvSafe.vertical - height;
    let x = maxX;
    let y = tvSafe.vertical;
    if (at) {
      const right = at.x + at.w + space.sm;
      const under = at.y + at.h + space.sm;
      y = at.y;
      if (right <= maxX) x = right;
      else if (at.w > 64 && at.h <= 64 && under <= maxY) [x, y] = [at.x, under];
      else x = at.x - POPUP_W - space.sm;
    }
    x = Math.max(minX, Math.min(maxX, x));
    y = Math.max(tvSafe.vertical, Math.min(maxY, y));
    return (
      <View style={styles.scrim}>
        <FocusGuide
          autoFocus
          trapFocusUp
          trapFocusDown
          trapFocusLeft
          trapFocusRight
          onLayout={(e) => setHeight(e.nativeEvent.layout.height)}
          // Drawn once its place is known, so it never shows at the wrong spot first.
          style={[styles.popup, { left: x, top: y, maxHeight: screen.height - tvSafe.vertical * 2, opacity: at && height ? 1 : 0 }]}
        >
          {heading}
          {children}
        </FocusGuide>
      </View>
    );
  }
  return (
    <View style={styles.scrim}>
      <FocusGuide autoFocus trapFocusUp trapFocusDown trapFocusLeft trapFocusRight style={[styles.panel, { width }]}>
        {heading}
        {children}
      </FocusGuide>
    </View>
  );
}

const styles = StyleSheet.create({
  // Over the page or the picture; the panel itself is opaque `surface`.
  scrim: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: colors.videoDim, alignItems: 'flex-end' },
  panel: {
    marginTop: tvSafe.vertical,
    marginBottom: tvSafe.vertical,
    marginRight: tvSafe.horizontal,
    flex: 1,
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    padding: space.lg,
  },
  popup: {
    position: 'absolute',
    width: POPUP_W,
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    padding: space.md,
  },
});
