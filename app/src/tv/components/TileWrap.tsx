// Tiles in rows that wrap: inside a music page's right column (an artist's albums, a genre's artists), or
// across the whole screen (`full`: Library's favorite artists and albums). For short lists only; long
// ones use MusicGrid, which draws a few rows at a time.
import type { ReactElement } from 'react';
import { useWindowDimensions, View } from 'react-native';
import { space, tvSafe } from '../../lib/theme';
import { pageListWidth } from './MusicPage';
import { tileGrow } from './TvShelf';

export const WRAP_COLUMNS = 4;

export function TileWrap<T>({
  items,
  keyOf,
  renderTile,
  columns = WRAP_COLUMNS,
  full,
}: {
  items: T[];
  keyOf: (item: T) => string;
  renderTile: (item: T, width: number) => ReactElement;
  columns?: number;
  /** The whole screen inside the safe margins, instead of a music page's right column. */
  full?: boolean;
}) {
  const { width } = useWindowDimensions();
  const gap = full ? space.xl : space.lg;
  const room = full ? width - tvSafe.horizontal * 2 : pageListWidth(width) - space.md * 2;
  const tile = Math.floor((room - gap * (columns - 1)) / columns);
  const grow = tileGrow(tile);
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', columnGap: gap, rowGap: space.md, paddingHorizontal: space.md, paddingVertical: grow }}>
      {items.map((i) => (
        <View key={keyOf(i)}>{renderTile(i, tile)}</View>
      ))}
    </View>
  );
}
