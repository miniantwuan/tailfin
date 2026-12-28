// The layout of every music page on the TV (album, artist, playlist, mix, genre; DESIGN.md §9 "Music"):
// the cover, name and buttons stay in a column at the left, and the songs or albums scroll at the right,
// so Play is always one Left away and the list never pushes the buttons off screen.
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { saveFavorite } from '../../lib/favorites';
import { useCurrentTrack } from '../../lib/player';
import { colors, space, tvSafe, tvType } from '../../lib/theme';
import { notice } from '../lib/music';
import { ReturnFocus } from '../lib/returnFocus';
import { TvButton } from './Focus';
import { MusicNotice } from './MusicNotice';
import { NowPlayingChip } from './NowPlayingChip';

export const PAGE_ART = 120;
const COLUMN_W = 264;
const GAP = space.xxl;
/** Width of the right-hand column on the 960 dp canvas (for grids of tiles in it). */
export const pageListWidth = (screenW: number) => screenW - tvSafe.horizontal * 2 - COLUMN_W - GAP;
const CHIP_ROOM = 48 + space.sm;

export function MusicPage({
  art,
  title,
  lines = [],
  actions,
  children,
}: {
  art: ReactNode;
  title: string;
  lines?: (string | null | undefined | false)[];
  /** The buttons, stacked (at most four, so the column always fits inside tvSafe). */
  actions: ReactNode;
  children: ReactNode;
}) {
  const somethingPlaying = Boolean(useCurrentTrack());
  return (
    <ReturnFocus>
    <View style={styles.page}>
      <View style={styles.column}>
        <View accessible={false} importantForAccessibility="no-hide-descendants">
          {art}
        </View>
        <Text style={[tvType.heading, { marginTop: space.lg }]} numberOfLines={2} accessibilityRole="header">
          {title}
        </Text>
        {lines.filter(Boolean).map((l) => (
          <Text key={l as string} style={[tvType.label, { marginTop: space.xs }]} numberOfLines={2}>
            {l}
          </Text>
        ))}
        <View style={styles.actions}>{actions}</View>
      </View>
      {/* The list starts under the Now playing pill when there is one, so the two never overlap. */}
      <View style={{ flex: 1, paddingTop: somethingPlaying ? tvSafe.vertical + CHIP_ROOM : 0 }}>{children}</View>
      <View style={styles.chip}>
        <NowPlayingChip />
      </View>
      <MusicNotice />
    </View>
    </ReturnFocus>
  );
}

/** Padding for the scrolling list in the right column (top only when no pill sits above it). */
export function usePageListPadding() {
  const somethingPlaying = Boolean(useCurrentTrack());
  return { paddingTop: somethingPlaying ? space.xs : tvSafe.vertical, paddingBottom: tvSafe.vertical + space.xl, paddingRight: tvSafe.horizontal };
}

/** A heading inside the right column ("Top songs", "Albums"). */
export function PageHeading({ title, first }: { title: string; first?: boolean }) {
  return (
    <Text style={[tvType.body, { fontWeight: '700', marginTop: first ? 0 : space.xl, marginBottom: space.sm, paddingHorizontal: space.md }]} accessibilityRole="header">
      {title}
    </Text>
  );
}

/** Favorite / Favorited for an album or artist: changes at once, goes back if Jellyfin refuses. */
export function TvFavoriteButton({ itemId, isFavorite }: { itemId: string; isFavorite?: boolean }) {
  const qc = useQueryClient();
  const [on, setOn] = useState(Boolean(isFavorite));
  const pending = useRef(false);
  useEffect(() => setOn(Boolean(isFavorite)), [isFavorite]);
  const toggle = async () => {
    if (pending.current) return;
    pending.current = true;
    const next = !on;
    setOn(next);
    try {
      await saveFavorite(qc, itemId, next);
    } catch {
      setOn(!next);
      notice("Couldn't update favorites. Check your connection to Jellyfin and try again.");
    } finally {
      pending.current = false;
    }
  };
  return <TvButton title={on ? 'Favorited' : 'Favorite'} icon={on ? 'heart' : 'heart-outline'} accessibilityState={{ selected: on }} onPress={toggle} />;
}

const styles = StyleSheet.create({
  page: { flex: 1, flexDirection: 'row', backgroundColor: colors.bg, paddingLeft: tvSafe.horizontal, gap: GAP },
  column: { width: COLUMN_W, paddingTop: tvSafe.vertical, paddingBottom: tvSafe.vertical },
  // Stacked, each as wide as the column, so Up and Down move through them and Right reaches the list.
  actions: { marginTop: space.lg, gap: space.sm, alignItems: 'stretch' },
  chip: { position: 'absolute', top: tvSafe.vertical, right: tvSafe.horizontal },
});
