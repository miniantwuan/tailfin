// The artist page's ••• sheet (DESIGN.md "Dislike shortcuts"): "Play more of this artist", "Play less of
// this artist" and "Dislike artist", the one that's set checked. A native formSheet route (app/artist-menu.tsx), like TrackMenu.
import { Ionicons } from './Icon';
import * as Haptics from 'expo-haptics';
import { router } from 'expo-router';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { create } from 'zustand';
import { setArtistChoice, useArtistChoice } from '../lib/taste';
import { colors, space, touch, type } from '../lib/theme';
import type { TasteChoice } from '../lib/twuanflix';
import { ActionSheet } from './ActionSheet';
import { ScreenToastHost } from './Toast';
import { Artwork, type IconName } from './ui';

const useArtistMenu = create<{ artist: { id: string; name: string; imageUrl?: string } | null }>(() => ({ artist: null }));

export function openArtistMenu(artist: { id: string; name: string; imageUrl?: string }) {
  Haptics.selectionAsync().catch(() => undefined);
  useArtistMenu.setState({ artist });
  router.push('/artist-menu');
}

const ROWS: { value: TasteChoice; label: string; icon: IconName }[] = [
  { value: 'more', label: 'Play more of this artist', icon: 'thumbs-up-outline' },
  { value: 'less', label: 'Play less of this artist', icon: 'trending-down-outline' },
  { value: 'dislike', label: 'Dislike artist', icon: 'thumbs-down-outline' },
];

export function ArtistMenuSheet() {
  const artist = useArtistMenu((s) => s.artist);
  const { choice, family } = useArtistChoice(artist ?? undefined);
  const insets = useSafeAreaInsets();
  if (!artist) return null;
  return (
    <ActionSheet
      overlay={<ScreenToastHost id="artist-menu" bottom={insets.bottom} />}
      header={
        <>
          <Artwork uri={artist.imageUrl} size={52} rounded placeholderIcon="person" />
          <View style={{ flex: 1 }}>
            <Text style={styles.title} numberOfLines={1}>
              {artist.name}
            </Text>
            {family ? (
              <Text style={styles.subtitle} numberOfLines={1}>
                {family}
              </Text>
            ) : null}
          </View>
        </>
      }
    >
      {ROWS.map((r) => {
        const set = choice === r.value;
        return (
          <Pressable
            key={r.value}
            accessibilityRole="button"
            accessibilityLabel={r.label}
            accessibilityState={{ checked: set }}
            style={({ pressed }) => [styles.action, pressed && { backgroundColor: colors.surfaceRaised }]}
            onPress={() => {
              if (router.canGoBack()) router.back();
              // Tapping the set one again puts the artist back to Normal.
              void setArtistChoice(artist, set ? 'normal' : r.value, choice);
            }}
          >
            <Ionicons name={r.icon} size={22} color={colors.text} />
            <Text style={[type.body, { flex: 1 }]}>{r.label}</Text>
            {set && <Ionicons name="checkmark" size={22} color={colors.accent} />}
          </Pressable>
        );
      })}
    </ActionSheet>
  );
}

const styles = StyleSheet.create({
  title: { ...type.body, fontWeight: '700' },
  subtitle: { ...type.label, marginTop: space.xs },
  action: { flexDirection: 'row', alignItems: 'center', gap: space.lg, paddingHorizontal: space.lg, minHeight: touch.row },
});
