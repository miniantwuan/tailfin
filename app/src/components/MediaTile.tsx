import { router } from 'expo-router';
import { Pressable, Text, View } from 'react-native';
import { imageUrl, type Item } from '../lib/jellyfin';
import { colors, type } from '../lib/theme';
import { Artwork } from './ui';

/** Album / artist / playlist tile used in rows and grids. */
export function MediaTile({ item, size = 150 }: { item: Item; size?: number }) {
  const isArtist = item.Type === 'MusicArtist';
  const subtitle = isArtist
    ? undefined
    : item.Type === 'Playlist'
      ? `${item.ChildCount ?? 0} ${item.ChildCount === 1 ? 'song' : 'songs'}`
      : [item.AlbumArtist, item.ProductionYear].filter(Boolean).join(' · ');
  return (
    <Pressable
      onPress={() => openItem(item)}
      style={({ pressed }) => ({ width: size, opacity: pressed ? 0.7 : 1 })}
    >
      <Artwork uri={imageUrl(item, size * 2)} size={size} rounded={isArtist} />
      <Text numberOfLines={1} style={{ color: colors.text, fontWeight: '600', marginTop: 8, textAlign: isArtist ? 'center' : 'left' }}>
        {item.Name}
      </Text>
      {subtitle ? (
        <Text numberOfLines={1} style={[type.small, { color: colors.textDim, marginTop: 2 }]}>
          {subtitle}
        </Text>
      ) : (
        <View />
      )}
    </Pressable>
  );
}

export function openItem(item: Pick<Item, 'Id' | 'Type'>) {
  if (item.Type === 'MusicAlbum') router.push(`/album/${item.Id}`);
  else if (item.Type === 'MusicArtist') router.push(`/artist/${item.Id}`);
  else if (item.Type === 'Playlist') router.push(`/playlist/${item.Id}`);
}
