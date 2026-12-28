// One horizontal row of music tiles with its heading (DESIGN.md §9): the same behaviour as the Watch rows
// (TvShelf): the D-pad moves along it, it stops at its ends, coming back lands on the tile used last, and
// the row slides itself so the focused tile always keeps the safe margin on both sides.
import { useRef, type ReactElement, type Ref, type RefObject } from 'react';
import { FlatList, Text, useWindowDimensions, View, type HostInstance } from 'react-native';
import { space, tvSafe, tvType } from '../../lib/theme';
import { MUSIC_TILE } from './MusicTile';
import { FocusGuide, tileGrow } from './TvShelf';

export interface ShelfTileProps {
  ref: Ref<HostInstance>;
  preferred: boolean;
  onFocus: () => void;
}

export function MusicShelf<T>({
  title,
  items,
  keyOf,
  renderTile,
  rowKey,
  tileRefs,
  preferredId,
  onTileFocus,
  tileWidth = MUSIC_TILE,
  tight,
}: {
  /** Less room above the row (Home's first two rows, so both fit on the first screen; §9). */
  tight?: boolean;
  title: string;
  items: T[];
  keyOf: (item: T) => string;
  /** Draws one tile; pass `ref`, `preferred` and `onFocus` on to it. */
  renderTile: (item: T, props: ShelfTileProps, index: number) => ReactElement;
  rowKey: string;
  /** Filled with each tile's view, keyed `${rowKey}:${key}`, so the screen can put focus back. */
  tileRefs?: RefObject<Map<string, HostInstance>>;
  /** `${rowKey}:${key}` of the tile that takes focus when the screen lands. */
  preferredId?: string;
  onTileFocus?: (key: string, index: number) => void;
  tileWidth?: number;
}) {
  const list = useRef<FlatList<T>>(null);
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
    const left = tvSafe.horizontal + index * (tileWidth + space.lg);
    if (left - tvSafe.horizontal < at.current) slideTo(left - tvSafe.horizontal);
    else if (left + tileWidth + tvSafe.horizontal > at.current + screenW) slideTo(left + tileWidth + tvSafe.horizontal - screenW);
  };
  if (!items.length) return null;
  const grow = tileGrow(tileWidth);
  return (
    <View style={{ marginTop: tight ? space.sm : space.lg }}>
      <Text style={[tvType.heading, { paddingHorizontal: tvSafe.horizontal }]} accessibilityRole="header">
        {title}
      </Text>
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
          keyExtractor={keyOf}
          showsHorizontalScrollIndicator={false}
          // Rows hold at most ~20 tiles: draw them all, so focus never lands on one that isn't there (§9).
          initialNumToRender={items.length}
          windowSize={items.length + 1}
          removeClippedSubviews={false}
          contentContainerStyle={{ paddingHorizontal: tvSafe.horizontal, paddingVertical: grow, gap: space.lg }}
          renderItem={({ item, index }) => {
            const key = `${rowKey}:${keyOf(item)}`;
            return renderTile(
              item,
              {
                ref: (v: HostInstance | null) => {
                  if (!tileRefs?.current) return;
                  if (v) tileRefs.current.set(key, v);
                  else tileRefs.current.delete(key);
                },
                preferred: preferredId === key,
                onFocus: () => {
                  settle(index);
                  onTileFocus?.(key, index);
                },
              },
              index,
            );
          }}
        />
      </FocusGuide>
    </View>
  );
}
