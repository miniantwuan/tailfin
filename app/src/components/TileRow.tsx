import type { ReactElement } from 'react';
import { FlatList } from 'react-native';
import type { Item } from '../lib/jellyfin';
import { space } from '../lib/theme';
import { MediaTile } from './MediaTile';

/** Every horizontal row of tiles on a screen, so the gutter and gap are the same everywhere. */
export function HorizontalRow<T>({ data, keyExtractor, renderItem }: { data: T[]; keyExtractor: (item: T) => string; renderItem: (item: T) => ReactElement }) {
  return (
    <FlatList
      horizontal
      data={data}
      keyExtractor={keyExtractor}
      renderItem={({ item }) => renderItem(item)}
      contentContainerStyle={{ paddingHorizontal: space.lg, gap: space.md, paddingBottom: space.sm }}
      showsHorizontalScrollIndicator={false}
    />
  );
}

/** Horizontal row of album / artist / playlist tiles, inset to the screen gutter. */
export function TileRow({ items, size = 150 }: { items: Item[]; size?: number }) {
  return <HorizontalRow data={items} keyExtractor={(i) => i.Id} renderItem={(item) => <MediaTile item={item} size={size} />} />;
}
