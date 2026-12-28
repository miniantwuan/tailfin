// One song in a list on the TV (DESIGN.md §9 "Music"): number or small cover, title, artist, length.
// Focused like every list row: `text` fill, words in `bg`. The song that's playing shows a small
// mark (a speaker while it plays, a pause sign while paused) and says so to screen readers, so it never rests on colour alone.
import { Ionicons } from '@expo/vector-icons';
import { forwardRef } from 'react';
import { Pressable, StyleSheet, Text, View, type HostInstance } from 'react-native';
import { Artwork, formatDuration } from '../../components/ui';
import { usePlayer, type Track } from '../../lib/player';
import { colors, radius, space, tvType } from '../../lib/theme';
import { useNoteFocus } from '../lib/returnFocus';
import { useFocused, usePreferred } from './Focus';

const ART = 44;

export const TvTrackRow = forwardRef<HostInstance, {
  track: Track;
  /** Album pages: the track number instead of the cover. */
  number?: number;
  /** Second line; default the artist. `null` hides it. */
  subtitle?: string | null;
  onPress: () => void;
  preferred?: boolean;
  onFocus?: () => void;
}>(function TvTrackRow({ track, number, subtitle, onPress, preferred, onFocus }, ref) {
  const f = useFocused();
  const own = usePreferred(ref, preferred);
  const note = useNoteFocus();
  const playing = usePlayer((s) => s.playing);
  const current = usePlayer((s) => s.queue[s.index]?.id === track.id);
  const fg = f.focused ? colors.bg : colors.text;
  const dim = f.focused ? colors.bg : colors.textDim;
  const second = subtitle === undefined ? track.artist : subtitle;
  return (
    <Pressable
      android_disableSound
      ref={own}
      onPress={onPress}
      hasTVPreferredFocus={preferred}
      onFocus={() => {
        f.onFocus();
        note(own.current);
        onFocus?.();
      }}
      onBlur={f.onBlur}
      accessibilityRole="button"
      accessibilityLabel={[track.name, second, current ? (playing ? 'Now playing' : 'Paused') : null, formatDuration(track.duration)].filter(Boolean).join(', ')}
      accessibilityHint="Plays from here"
      style={[styles.row, { backgroundColor: f.focused ? colors.text : 'transparent' }]}
    >
      {number !== undefined ? (
        <View style={styles.number}>
          {current ? <Ionicons name={playing ? 'volume-medium' : 'pause'} size={20} color={fg} /> : <Text style={[tvType.label, { color: dim }]}>{number}</Text>}
        </View>
      ) : (
        <Artwork uri={track.imageUrl} size={ART} style={{ borderRadius: radius.sm }} />
      )}
      <View style={{ flex: 1 }}>
        <Text style={[tvType.rowTitle, { color: fg }]} numberOfLines={1}>
          {track.name}
        </Text>
        {second ? (
          <Text style={[tvType.label, { color: dim }]} numberOfLines={1}>
            {second}
          </Text>
        ) : null}
      </View>
      {current && number === undefined ? <Ionicons name={playing ? 'volume-medium' : 'pause'} size={20} color={fg} /> : null}
      <Text style={[tvType.label, { color: dim }]}>{formatDuration(track.duration)}</Text>
    </Pressable>
  );
});

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, minHeight: 56, paddingHorizontal: space.md, paddingVertical: space.xs, borderRadius: radius.md },
  number: { width: ART, alignItems: 'center' },
});
