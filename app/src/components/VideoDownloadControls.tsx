// Download controls for movies and episodes (DESIGN.md §2 "Video downloads").
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native';
import type { VideoItem } from '../lib/jellyfin';
import { colors, radius, touch } from '../lib/theme';
import {
  confirmRemoveVideoDownload,
  downloadA11yState,
  downloadingAlert,
  downloadPercent,
  nameOf,
  startVideoDownloads,
  useStartingVideoDownload,
} from '../lib/videoDownloadActions';
import { useVideoDownload } from '../lib/videoDownloads';
import { IconButton, LabeledIcon } from './ui';

/**
 * The movie page's "Download" LabeledIcon (DESIGN.md §2 "Video downloads"): spinner while it's checked
 * (`checking`) → "Download" → "Preparing" with the spinner (server remux) → spinner and "42%" (tap: Pause / Cancel download / Keep), "Waiting" (the page
 * adds the Wi-Fi note), "Paused", "Couldn't finish" → "Downloaded" (checked; tap asks to remove it).
 * `offered`: the account and the file allow it; a download already on the phone shows either way.
 */
export function MovieDownloadAction({ item, offered, checking }: { item: VideoItem; offered: boolean; checking?: boolean }) {
  const d = useVideoDownload(item.Id);
  const starting = useStartingVideoDownload(item.Id);
  if (!d && checking) return <LabeledIcon icon="arrow-down-circle-outline" label="Download" loading onPress={() => undefined} />;
  if (!d && !offered) return null;
  if (!d) {
    return <LabeledIcon icon="arrow-down-circle-outline" label="Download" loading={starting} onPress={() => startVideoDownloads([item.Id], nameOf(item))} />;
  }
  if (d.state === 'done') {
    return <LabeledIcon icon="checkmark-circle" label="Downloaded" checked onPress={() => confirmRemoveVideoDownload(item)} />;
  }
  const open = () => downloadingAlert(d, nameOf(item));
  const a11y = downloadA11yState(d);
  if (d.state === 'preparing') return <LabeledIcon icon="arrow-down-circle-outline" label="Preparing" accessibilityLabel={a11y} spinner onPress={open} />;
  if (d.state === 'waiting-wifi') return <LabeledIcon icon="wifi" label="Waiting" accessibilityLabel={a11y} onPress={open} />;
  if (d.state === 'paused') return <LabeledIcon icon="pause" label="Paused" accessibilityLabel={a11y} onPress={open} />;
  if (d.state === 'failed') return <LabeledIcon icon="refresh" label="Couldn't finish" accessibilityLabel={a11y} onPress={open} />;
  return <LabeledIcon icon="arrow-down-circle-outline" label={`${downloadPercent(d)}%`} accessibilityLabel={a11y} spinner onPress={open} />;
}

/**
 * One 44×44 control at the right of an episode row: Download (arrow), a ring while downloading, `wifi`
 * while waiting for Wi-Fi, `pause` when paused, `refresh` when it couldn't finish, a checkmark in accent
 * when it's on the phone. Hidden from screen readers when the row carries it as an action (`inRow`).
 */
export function EpisodeDownloadButton({ item, offered, inRow = true }: { item: VideoItem; offered: boolean; inRow?: boolean }) {
  const d = useVideoDownload(item.Id);
  const starting = useStartingVideoDownload(item.Id);
  // In a row that is one accessible button, the row offers these as its actions (DESIGN.md §2).
  const hidden = inRow ? { accessibilityElementsHidden: true, importantForAccessibility: 'no-hide-descendants' as const } : {};
  if (!d && !offered) return null;
  if (starting) {
    return (
      <View {...hidden} style={styles.box} accessibilityLabel="Starting download" accessible={!inRow}>
        <ActivityIndicator color={colors.textDim} />
      </View>
    );
  }
  if (!d) {
    return (
      <View {...hidden}>
        <IconButton name="arrow-down-circle-outline" label="Download" color={colors.textDim} onPress={() => startVideoDownloads([item.Id], nameOf(item))} />
      </View>
    );
  }
  if (d.state === 'done') {
    return (
      <View {...hidden}>
        <IconButton name="checkmark-circle" label="Downloaded" color={colors.accent} onPress={() => confirmRemoveVideoDownload(item)} />
      </View>
    );
  }
  const open = () => downloadingAlert(d, nameOf(item));
  const glyph = d.state === 'waiting-wifi' ? 'wifi' : d.state === 'paused' ? 'pause' : d.state === 'failed' ? 'refresh' : undefined;
  if (glyph) {
    return (
      <View {...hidden}>
        <IconButton name={glyph} label={downloadA11yState(d)!} color={colors.textDim} onPress={open} />
      </View>
    );
  }
  return (
    <View {...hidden}>
      <Pressable
        onPress={open}
        accessibilityRole="button"
        accessibilityLabel={downloadA11yState(d)}
        style={({ pressed }) => [styles.box, { opacity: pressed ? 0.5 : 1 }]}
      >
        {/* Preparing (the server repackages the file first): a small spinner, so it doesn't look stuck. */}
        {d.state === 'preparing' ? <ActivityIndicator color={colors.textDim} /> : <ProgressRing percent={downloadPercent(d)} />}
      </Pressable>
    </View>
  );
}

const RING = 30;
const STROKE = 2;

/**
 * A ring that fills clockwise (no number: the percentage is in the screen-reader label). Built from two half-circles (no SVG
 * library in the app): each half is a clipped, rotated circle with two coloured border sides.
 */
export function ProgressRing({ percent }: { percent: number }) {
  const p = Math.max(0, Math.min(100, percent));
  const deg = (p / 100) * 360;
  const fill = colors.accent;
  // Right half shows 0–180°, left half 180–360°.
  const right = Math.min(deg, 180);
  const left = Math.max(0, deg - 180);
  return (
    <View style={styles.ring}>
      <View style={[StyleSheet.absoluteFill, styles.track]} />
      <View style={[styles.half, { left: RING / 2 }]}>
        <View style={[styles.arc, { left: -RING / 2, borderTopColor: fill, borderRightColor: fill, transform: [{ rotate: `${right - 135}deg` }] }]} />
      </View>
      <View style={[styles.half, { left: 0 }]}>
        {left > 0 && (
          <View style={[styles.arc, { left: 0, borderBottomColor: fill, borderLeftColor: fill, transform: [{ rotate: `${left - 135}deg` }] }]} />
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  box: { minWidth: touch.min, minHeight: touch.min, alignItems: 'center', justifyContent: 'center' },
  ring: { width: RING, height: RING, alignItems: 'center', justifyContent: 'center' },
  track: { borderRadius: radius.pill, borderWidth: STROKE, borderColor: colors.border },
  half: { position: 'absolute', top: 0, width: RING / 2, height: RING, overflow: 'hidden' },
  arc: {
    position: 'absolute',
    top: 0,
    width: RING,
    height: RING,
    borderRadius: radius.pill,
    borderWidth: STROKE,
    borderColor: 'transparent',
  },
});
