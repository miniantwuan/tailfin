// "Now playing" on the TV (DESIGN.md §9 "Music"): the TV's stand-in for the phone's mini player. A pill
// with the cover and the song's name, at the right end of the nav row and at the top right of music
// pages, shown only while there is a song. Select opens Now Playing. Focused like a button (`text` fill).
import { Ionicons } from '@expo/vector-icons';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Artwork } from '../../components/ui';
import { useCurrentTrack, usePlayer } from '../../lib/player';
import { colors, radius, space, tvType } from '../../lib/theme';
import { openNowPlaying } from '../lib/music';
import { useFocused } from './Focus';

export function NowPlayingChip({ onFocus, onBlur }: { onFocus?: () => void; onBlur?: () => void }) {
  const track = useCurrentTrack();
  const playing = usePlayer((s) => s.playing);
  const f = useFocused();
  if (!track) return null;
  const fg = f.focused ? colors.bg : colors.text;
  return (
    <Pressable
      android_disableSound
      onPress={openNowPlaying}
      onFocus={() => {
        f.onFocus();
        onFocus?.();
      }}
      onBlur={() => {
        f.onBlur();
        onBlur?.();
      }}
      accessibilityRole="button"
      accessibilityLabel={`Now playing, ${track.name}, ${track.artist}${playing ? '' : ', paused'}`}
      accessibilityHint="Opens Now Playing"
      style={[styles.chip, { backgroundColor: f.focused ? colors.text : colors.surface }]}
    >
      <Artwork uri={track.imageUrl} size={32} style={{ borderRadius: radius.sm }} />
      <View style={{ flexShrink: 1 }}>
        <Text style={[tvType.label, { color: fg, fontWeight: '600' }]} numberOfLines={1}>
          {track.name}
        </Text>
      </View>
      {/* A state, not an action (Select opens Now Playing): a speaker while it plays, the word while paused. */}
      {playing ? <Ionicons name="volume-medium" size={18} color={fg} /> : <Text style={[tvType.label, { color: fg }]}>Paused</Text>}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  chip: { flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: 48, maxWidth: 300, paddingLeft: space.sm, paddingRight: space.lg, borderRadius: radius.pill },
});
