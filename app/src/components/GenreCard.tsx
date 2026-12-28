import { router } from 'expo-router';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { imageUrl, type GenreFamilyInfo, type Item } from '../lib/jellyfin';
import { colors, radius, space, type } from '../lib/theme';
import { Collage } from './MixCard';

/** Cover URLs for a genre's collage (albums Jellyfin has art for). */
export const genreCovers = (g: Pick<GenreFamilyInfo, 'collage'>, px: number) => g.collage.map((c) => imageUrl({ Id: c.id, ImageTags: { Primary: c.imageTag } } as Item, px)!);

/** A music genre family (DESIGN.md "Music genres"): 16:9 card, album collage (or one cover, or the placeholder), the name over a scrim. */
export function GenreCard({ genre: g, width }: { genre: GenreFamilyInfo; width: number }) {
  const height = (width * 9) / 16;
  return (
    <Pressable
      onPress={() => router.push({ pathname: '/genre/[id]', params: { id: g.key, name: g.name } })}
      accessibilityRole="button"
      accessibilityLabel={`${g.name}, ${g.albumCount} ${g.albumCount === 1 ? 'album' : 'albums'}`}
      style={({ pressed }) => [{ width, height, borderRadius: radius.md, overflow: 'hidden', opacity: pressed ? 0.8 : 1 }]}
    >
      <Collage covers={genreCovers(g, Math.round(width))} width={width} height={height} />
      <View style={[StyleSheet.absoluteFill, styles.scrim]}>
        <Text style={type.heading} numberOfLines={2}>
          {g.name}
        </Text>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  scrim: { backgroundColor: colors.scrim, justifyContent: 'flex-end', padding: space.md },
});
