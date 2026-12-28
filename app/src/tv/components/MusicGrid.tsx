// A grid of music tiles on the TV (DESIGN.md §9 "Music"): Library's albums, artists, genres and playlists.
// Six across the 960 dp canvas by default, first column on the safe edge, room around every tile for its
// focused grow and ring. Rows are drawn well ahead of the focused one, and more are fetched before the end.
import { useMemo, type ReactElement } from 'react';
import { FlatList, useWindowDimensions, View } from 'react-native';
import { space, tvSafe } from '../../lib/theme';
import { MUSIC_TILE_TEXT } from './MusicTile';
import { tileGrow } from './TvShelf';

const GAP = space.xl;

export function MusicGrid<T>({
  items,
  keyOf,
  renderTile,
  columns = 6,
  inset = tvSafe.horizontal,
  width: available,
  header,
  empty,
  onEndReached,
  paddingTop = 0,
  paddingBottom = tvSafe.vertical + space.xl,
}: {
  items: T[];
  keyOf: (item: T) => string;
  renderTile: (item: T, width: number, index: number) => ReactElement;
  columns?: number;
  /** Space left and right of the tiles (the safe margin on a full-width grid). */
  inset?: number;
  /** The width the grid has; default the whole screen. */
  width?: number;
  header?: ReactElement;
  empty?: ReactElement;
  onEndReached?: () => void;
  paddingTop?: number;
  paddingBottom?: number;
}) {
  const { width: screen } = useWindowDimensions();
  const tile = Math.floor(((available ?? screen) - inset * 2 - GAP * (columns - 1)) / columns);
  const grow = tileGrow(tile);
  const rows = useMemo(() => {
    const out: T[][] = [];
    for (let i = 0; i < items.length; i += columns) out.push(items.slice(i, i + columns));
    return out;
  }, [items, columns]);
  return (
    <FlatList
      data={rows}
      keyExtractor={(row) => keyOf(row[0])}
      showsVerticalScrollIndicator={false}
      ListHeaderComponent={header}
      ListEmptyComponent={empty}
      initialNumToRender={5}
      windowSize={9}
      removeClippedSubviews={false}
      onEndReached={onEndReached}
      onEndReachedThreshold={2}
      contentContainerStyle={{ paddingTop, paddingBottom, flexGrow: 1 }}
      renderItem={({ item: row, index: r }) => (
        <View style={{ flexDirection: 'row', gap: GAP, height: tile + MUSIC_TILE_TEXT + grow * 2, paddingVertical: grow, paddingHorizontal: inset }}>
          {row.map((item, c) => (
            <View key={keyOf(item)}>{renderTile(item, tile, r * columns + c)}</View>
          ))}
        </View>
      )}
    />
  );
}
