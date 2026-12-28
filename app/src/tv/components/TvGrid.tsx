// A grid of posters on the TV (DESIGN.md §9): "See all" and Search results. Six posters across the 960 dp
// canvas, first column on the safe edge, room around every tile for its focused grow and ring. Rows are
// drawn well ahead of the focused one, so focus never lands on a poster that isn't there yet.
import { useMemo, type ReactElement, type RefObject } from 'react';
import { FlatList, useWindowDimensions, View, type HostInstance } from 'react-native';
import type { VideoItem } from '../../lib/jellyfin';
import { space, tvSafe } from '../../lib/theme';
import { tileGrow } from './TvShelf';
import { TILE_TEXT_HEIGHT, TvTile } from './TvTile';

export const GRID_COLUMNS = 6;
const GAP = space.xl;

export function TvGrid({
  items,
  header,
  empty,
  onSelect,
  onHold,
  preferredId,
  tileRefs,
  onTileFocus,
}: {
  items: VideoItem[];
  /** Above the posters (title, chips, a text field); scrolls away with them. */
  header?: ReactElement;
  /** Shown under the header when there are no posters (loading, empty, error). */
  empty?: ReactElement;
  onSelect: (item: VideoItem) => void;
  onHold?: (item: VideoItem) => void;
  /** This poster takes focus when the screen lands. */
  preferredId?: string;
  /** Filled with each poster's view by item id, so the screen can put focus back. */
  tileRefs?: RefObject<Map<string, HostInstance>>;
  onTileFocus?: (item: VideoItem, index: number) => void;
}) {
  const { width: screen } = useWindowDimensions();
  const width = Math.floor((screen - tvSafe.horizontal * 2 - GAP * (GRID_COLUMNS - 1)) / GRID_COLUMNS);
  const grow = tileGrow(width * 1.5);
  const rowHeight = width * 1.5 + TILE_TEXT_HEIGHT + grow * 2;
  const rows = useMemo(() => {
    const out: VideoItem[][] = [];
    for (let i = 0; i < items.length; i += GRID_COLUMNS) out.push(items.slice(i, i + GRID_COLUMNS));
    return out;
  }, [items]);
  return (
    <FlatList
      data={rows}
      keyExtractor={(row) => row[0].Id}
      showsVerticalScrollIndicator={false}
      ListHeaderComponent={header}
      ListEmptyComponent={empty}
      // About two screens of rows drawn ahead of and behind the focused one.
      initialNumToRender={4}
      windowSize={7}
      removeClippedSubviews={false}
      contentContainerStyle={{ paddingBottom: tvSafe.vertical + space.xl, flexGrow: 1 }}
      renderItem={({ item: row, index: r }) => (
        <View style={{ flexDirection: 'row', gap: GAP, height: rowHeight, paddingVertical: grow, paddingHorizontal: tvSafe.horizontal }}>
          {row.map((item, c) => (
            <TvTile
              key={item.Id}
              ref={(v) => {
                if (!tileRefs?.current) return;
                if (v) tileRefs.current.set(item.Id, v);
                else tileRefs.current.delete(item.Id);
              }}
              item={item}
              width={width}
              preferred={preferredId === item.Id}
              onPress={() => onSelect(item)}
              onLongPress={onHold ? () => onHold(item) : undefined}
              onFocus={() => onTileFocus?.(item, r * GRID_COLUMNS + c)}
            />
          ))}
        </View>
      )}
    />
  );
}
