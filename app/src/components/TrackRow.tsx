import { Ionicons } from './Icon';
import { useQueryClient } from '@tanstack/react-query';
import { memo, useEffect, useRef, useState } from 'react';
import { Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import { saveFavorite } from '../lib/favorites';
import { usePlayer, type Track } from '../lib/player';
import { useDownloads } from '../lib/downloads';
import { colors, space, type } from '../lib/theme';
import { openTrackMenu } from './TrackMenu';
import { Artwork, formatDuration } from './ui';

interface Props {
  track: Track;
  onPress: () => void;
  /** Show the track number instead of artwork (album view). */
  number?: number;
  showArtwork?: boolean;
  /** Second line. Defaults to the artist; pass null to hide it. */
  subtitle?: string | null;
  /** In the Downloads list every song is downloaded, so the mark adds nothing. */
  hideDownloadMark?: boolean;
}

export const TrackRow = memo(function TrackRow({ track, onPress, number, showArtwork = true, subtitle, hideDownloadMark = false }: Props) {
  const isCurrent = usePlayer((s) => s.queue[s.index]?.id === track.id);
  const downloaded = useDownloads((s) => Boolean(s.songs[track.id]));
  const favorite = useFavoriteToggle(track);
  const showDownloaded = downloaded && !hideDownloadMark;
  const secondLine = subtitle === undefined ? track.artist : subtitle;
  const duration = formatDuration(track.duration);
  // One button for screen readers ("Intro, Radiohead, 3:00"); the heart and ••• are its actions (DESIGN.md §2).
  const a11yLabel = [track.name, secondLine, duration, isCurrent && 'Now playing', showDownloaded && 'Downloaded', favorite.on && 'Favorited']
    .filter(Boolean)
    .join(', ');
  return (
    <Pressable
      onPress={onPress}
      onLongPress={() => openTrackMenu(track)}
      style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.surface }]}
      accessibilityRole="button"
      accessibilityLabel={a11yLabel}
      accessibilityActions={[
        { name: 'favorite', label: favorite.on ? 'Remove from favorites' : 'Favorite' },
        { name: 'menu', label: 'More options' },
      ]}
      onAccessibilityAction={(e) => {
        if (e.nativeEvent.actionName === 'favorite') favorite.toggle();
        if (e.nativeEvent.actionName === 'menu') openTrackMenu(track);
      }}
    >
      {number !== undefined ? (
        <Text style={[styles.number, isCurrent && { color: colors.accent }]}>{number}</Text>
      ) : showArtwork ? (
        <Artwork uri={track.imageUrl} size={48} />
      ) : null}
      <View style={{ flex: 1 }}>
        <Text style={[styles.title, isCurrent && { color: colors.accent }]} numberOfLines={1}>
          {track.name}
        </Text>
        {secondLine !== null ? (
          <Text style={styles.subtitle} numberOfLines={1}>
            {secondLine}
          </Text>
        ) : null}
      </View>
      {/* Hidden from screen readers: the row's own actions do the same, so nothing is heard twice. */}
      <Pressable onPress={favorite.toggle} hitSlop={13} {...hideFromA11y}>
        <Ionicons name={favorite.on ? 'heart' : 'heart-outline'} size={18} color={favorite.on ? colors.accent : colors.textFaint} />
      </Pressable>
      {showDownloaded && <Ionicons name="arrow-down-circle" size={14} color={colors.textDim} />}
      <Text style={styles.duration}>{duration}</Text>
      <Pressable hitSlop={12} onPress={() => openTrackMenu(track)} {...hideFromA11y}>
        <Ionicons name="ellipsis-horizontal" size={20} color={colors.textDim} />
      </Pressable>
    </Pressable>
  );
});

const hideFromA11y = { accessible: false, accessibilityElementsHidden: true, importantForAccessibility: 'no-hide-descendants' as const };

/** Favorite or unfavorite a song right from any list: optimistic, then saved to Jellyfin. */
function useFavoriteToggle(track: Track) {
  const qc = useQueryClient();
  const [on, setOn] = useState(Boolean(track.isFavorite));
  const pending = useRef(false);
  useEffect(() => setOn(Boolean(track.isFavorite)), [track.isFavorite]);

  const toggle = async () => {
    if (pending.current) return;
    pending.current = true;
    const next = !on;
    setOn(next);
    try {
      // Updates every list showing this song right away, then saves to Jellyfin.
      await saveFavorite(qc, track.id, next);
    } catch {
      setOn(!next);
      Alert.alert("Couldn't update favorites", 'Check your connection to Jellyfin and try again.');
    } finally {
      pending.current = false;
    }
  };

  return { on, toggle };
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.sm },
  number: { width: 28, textAlign: 'center', color: colors.textDim, fontVariant: ['tabular-nums'] },
  title: type.rowTitle,
  subtitle: { ...type.label, marginTop: 2 },
  duration: { ...type.small, fontVariant: ['tabular-nums'] },
});
