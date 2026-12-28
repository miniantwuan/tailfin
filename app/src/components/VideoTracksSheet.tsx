// "Subtitles & audio" sheet for the video player (DESIGN.md Watch › Player). A native sheet route
// (app/video-tracks.tsx), like the track menu, so iOS layers it above the full-screen player.
import { Ionicons } from './Icon';
import { router } from 'expo-router';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { VideoTrack } from '../lib/jellyfin';
import { FormHeading } from './ui';
import { colors, space, type, touch } from '../lib/theme';
import { sheetBottomPadding } from '../lib/sheet';
import { useVideoTracks } from '../lib/videoTracks';
import { audioLabel, BURN_IN_NOTE, numbered, subtitleLabel } from '../lib/videoTrackLabels';

function Row({ label, detail, warning, selected, onPress }: { label: string; detail?: string; warning?: string; selected: boolean; onPress: () => void }) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="radio"
      accessibilityState={{ checked: selected }}
      // " · " can be read out as "dot"; spoken as a pause instead.
      accessibilityLabel={[label, detail, warning].filter(Boolean).join(', ').replace(/ · /g, ', ')}
      style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.surfaceRaised }]}
    >
      <View style={{ flex: 1 }}>
        <Text style={type.body} numberOfLines={1}>
          {label}
        </Text>
        {detail ? <Text style={[type.small, { color: colors.textDim }]}>{detail}</Text> : null}
        {warning ? <Text style={[type.small, { color: colors.warning }]}>{warning}</Text> : null}
      </View>
      {selected && <Ionicons name="checkmark" size={22} color={colors.accent} />}
    </Pressable>
  );
}

const defaultNote = (t: VideoTrack) => (t.isDefault ? 'Default' : undefined);

export function VideoTracksSheet() {
  const { audio, subtitles, audioIndex, subtitleIndex, choose } = useVideoTracks();
  const audioNames = numbered(audio, audioLabel);
  const subtitleNames = numbered(subtitles, (t) => subtitleLabel(t));
  const insets = useSafeAreaInsets();
  const pick = (kind: 'audio' | 'subtitle', index: number) => {
    if (router.canGoBack()) router.back();
    choose?.(kind, index);
  };
  return (
    <ScrollView style={styles.sheet} contentContainerStyle={{ paddingBottom: sheetBottomPadding(insets.bottom) }}>
      {audio.length > 1 && (
        <View accessibilityRole="radiogroup" accessibilityLabel="Audio">
          <FormHeading title="Audio" style={styles.heading} />
          {audio.map((t, i) => (
            <Row key={t.index} label={audioNames[i]} detail={defaultNote(t)} selected={t.index === audioIndex} onPress={() => pick('audio', t.index)} />
          ))}
        </View>
      )}
      {subtitles.length > 0 && (
        <View accessibilityRole="radiogroup" accessibilityLabel="Subtitles">
          {/* Groups sit space.xl apart (DESIGN.md §1). */}
          <FormHeading title="Subtitles" style={audio.length > 1 ? styles.nextHeading : styles.heading} />
          <Row label="Off" selected={subtitleIndex === undefined || subtitleIndex < 0} onPress={() => pick('subtitle', -1)} />
          {subtitles.map((t, i) => (
            <Row
              key={t.index}
              label={subtitleNames[i]}
              detail={defaultNote(t)}
              // Burned into the picture on this player (phone or TV): Jellyfin has to re-encode the whole video.
              warning={t.needsBurnIn ? BURN_IN_NOTE : undefined}
              selected={t.index === subtitleIndex}
              onPress={() => pick('subtitle', t.index)}
            />
          ))}
        </View>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  sheet: { backgroundColor: colors.surface, paddingTop: space.lg },
  heading: { paddingHorizontal: space.lg },
  nextHeading: { paddingHorizontal: space.lg, marginTop: space.xl },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.lg, minHeight: touch.row },
});
