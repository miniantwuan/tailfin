// One horizontal row of tiles with its heading (DESIGN.md §9): the D-pad moves along it, it stops at its
// ends, and coming back into it lands on the tile used last (TVFocusGuideView autoFocus). The first tile
// lines up with the safe edge; the row itself may bleed past it.
import { useRef, type ReactNode, type RefObject } from 'react';
import { FlatList, Platform, Text, TVFocusGuideView, useWindowDimensions, View, type HostInstance } from 'react-native';
import type { VideoItem } from '../../lib/jellyfin';
import { focus, space, tvSafe, tvType } from '../../lib/theme';
import { TvButton } from './Focus';
import { TILE, TvTile } from './TvTile';

/** TVFocusGuideView exists only in react-native-tvos; the web preview uses a plain View. */
export const FocusGuide: typeof TVFocusGuideView = Platform.isTV ? TVFocusGuideView : (View as unknown as typeof TVFocusGuideView);

/** Room a focused tile needs around it (its 1.06 grow plus the ring), so nothing is ever clipped (§9). */
export const tileGrow = (imageHeight: number) => Math.ceil((imageHeight * (focus.scale - 1)) / 2) + focus.ring + focus.gap + space.xs;

/** The "See all" button's place in `tileRefs`: `${rowKey}:${SEE_ALL}`. */
export const SEE_ALL = 'see-all';

export function TvShelf({
  title,
  items,
  shape = 'poster',
  onSelect,
  preferredId,
  tileRefs,
  rowKey,
  onTileFocus,
  hint,
  note,
  titleLines,
  tight,
  header,
  onHold,
  seeAll,
  onSeeAllFocus,
}: {
  title: string;
  items: VideoItem[];
  shape?: 'poster' | 'still';
  onSelect: (item: VideoItem) => void;
  /** This tile takes focus when the screen lands (first landing or coming back). */
  preferredId?: string;
  /** Filled with each tile's view, keyed `${rowKey}:${id}`, so the screen can put focus back on return. */
  tileRefs?: RefObject<Map<string, HostInstance>>;
  rowKey: string;
  onTileFocus?: (key: string, item: VideoItem) => void;
  hint?: (item: VideoItem) => string | undefined;
  /** A short word on each picture (TvTile's `note`). */
  note?: (item: VideoItem) => string | undefined;
  /** Title lines reserved under each picture (TvTile's `titleLines`). */
  titleLines?: number;
  /** No extra room above the row (Home's first row, so the second fits on the first screen; §9). */
  tight?: boolean;
  header?: ReactNode;
  /** Holding Select on a tile. */
  onHold?: (key: string, item: VideoItem) => void;
  /** "See all" after the last tile (the phone's See all on the row's heading, where the D-pad reaches it). */
  seeAll?: () => void;
  onSeeAllFocus?: () => void;
}) {
  // The row slides itself (Android's own focus scrolling is off below, as on the page, §9): Android only
  // fitted the tile's own box, so the last tile stopped against the screen edge and one more press was
  // needed to see it whole (the owner's Shield, 2026-12-19). A focused tile always keeps the safe margin
  // on both sides; the first tile brings the row to its start, the last tile or See all to its end.
  const list = useRef<FlatList<VideoItem>>(null);
  const { width: screenW } = useWindowDimensions();
  const at = useRef(0);
  const contentW = useRef(0);
  const slideTo = (x: number) => {
    const to = Math.max(0, Math.min(x, Math.max(0, contentW.current - screenW)));
    if (to === at.current) return;
    at.current = to;
    list.current?.scrollToOffset({ offset: to, animated: true });
  };
  const settle = (index: number) => {
    const w = TILE[shape];
    const left = tvSafe.horizontal + index * (w + space.lg);
    if (left - tvSafe.horizontal < at.current) slideTo(left - tvSafe.horizontal);
    else if (left + w + tvSafe.horizontal > at.current + screenW) slideTo(left + w + tvSafe.horizontal - screenW);
  };
  if (!items.length) return null;
  // Room above and below for a focused tile's grow, so nothing is ever clipped.
  const grow = tileGrow(shape === 'poster' ? 180 : 107);
  return (
    <View style={{ marginTop: tight ? 0 : space.lg }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: tvSafe.horizontal }}>
        <Text style={[tvType.heading, { flex: 1 }]} accessibilityRole="header">
          {title}
        </Text>
        {header}
      </View>
      <FocusGuide autoFocus trapFocusLeft trapFocusRight>
        <FlatList
          ref={list}
          horizontal
          scrollEnabled={false}
          scrollsChildToFocus={false}
          onContentSizeChange={(w) => {
            contentW.current = w;
          }}
          data={items}
          keyExtractor={(i) => i.Id}
          showsHorizontalScrollIndicator={false}
          // Rows hold at most ~20 tiles: draw them all, so focus never lands on one that isn't there (§9).
          initialNumToRender={items.length}
          windowSize={items.length + 1}
          removeClippedSubviews={false}
          contentContainerStyle={{ paddingHorizontal: tvSafe.horizontal, paddingVertical: grow, gap: space.lg }}
          ListFooterComponent={
            seeAll ? (
              // Level with the middle of the pictures.
              <View style={{ height: shape === 'poster' ? TILE.poster * 1.5 : (TILE.still * 9) / 16, justifyContent: 'center', paddingHorizontal: space.sm }}>
                <TvButton
                  ref={(v) => {
                    if (!tileRefs?.current) return;
                    if (v) tileRefs.current.set(`${rowKey}:${SEE_ALL}`, v);
                    else tileRefs.current.delete(`${rowKey}:${SEE_ALL}`);
                  }}
                  title="See all"
                  accessibilityLabel={`See all, ${title}`}
                  onPress={seeAll}
                  onFocus={() => {
                    slideTo(contentW.current);
                    onSeeAllFocus?.();
                  }}
                />
              </View>
            ) : undefined
          }
          renderItem={({ item, index }) => {
            const key = `${rowKey}:${item.Id}`;
            return (
              <TvTile
                ref={(v) => {
                  if (!tileRefs?.current) return;
                  if (v) tileRefs.current.set(key, v);
                  else tileRefs.current.delete(key);
                }}
                item={item}
                shape={shape}
                preferred={preferredId === key}
                onPress={() => onSelect(item)}
                onLongPress={onHold ? () => onHold(key, item) : undefined}
                onFocus={() => {
                  settle(index);
                  onTileFocus?.(key, item);
                }}
                hint={hint?.(item)}
                note={note?.(item)}
                titleLines={titleLines}
              />
            );
          }}
        />
      </FocusGuide>
    </View>
  );
}
