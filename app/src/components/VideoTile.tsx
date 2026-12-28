import { Ionicons } from './Icon';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { videoImageUrl, type VideoItem } from '../lib/jellyfin';
import { colors, radius, space, type } from '../lib/theme';
import { episodeCode, openVideo, progress, resumeSeconds, ticksToSeconds } from '../lib/watch';
import { Artwork, ProgressBar } from './ui';
import { useQueryClient } from '@tanstack/react-query';
import { openVideoMenu, runVideoAction, videoActions, type VideoMenuContext } from '../lib/videoMenu';

/** The image part of a video tile (DESIGN.md "Watch"): `Artwork` as a poster (2:3) or still (16:9), plus progress bar and watched mark. */
export function VideoImage({ item, shape, width }: { item: VideoItem; shape: 'poster' | 'still'; width: number }) {
  const height = shape === 'poster' ? width * 1.5 : (width * 9) / 16;
  const p = progress(item);
  return (
    <View style={{ width, height, borderRadius: radius.md, overflow: 'hidden' }}>
      <Artwork
        uri={videoImageUrl(item, shape === 'poster' ? 'poster' : 'thumb', Math.round(width * 2))}
        size={width}
        style={{ height }}
        placeholderIcon={item.Type === 'Movie' ? 'film-outline' : 'tv-outline'}
      />
      {p !== undefined && (
        <ProgressBar value={p} style={styles.track} />
      )}
      {item.UserData?.Played && (
        <View style={styles.watched}>
          <Ionicons name="checkmark-circle" size={20} color={colors.text} />
        </View>
      )}
    </View>
  );
}

/** "Severance" / "S2 · E3 · Hello" for episodes; title / year otherwise. */
export function videoTitles(item: VideoItem): { title: string; subtitle?: string } {
  if (item.Type === 'Episode') {
    return { title: item.SeriesName ?? item.Name, subtitle: [episodeCode(item), item.Name].filter(Boolean).join(' · ') };
  }
  return { title: item.Name, subtitle: item.ProductionYear ? String(item.ProductionYear) : undefined };
}

/** What a screen reader hears about watch state: "watched", "23 minutes left". */
export function watchState(item: VideoItem): string | undefined {
  if (item.UserData?.Played) return 'watched';
  if (progress(item) === undefined) return undefined;
  const left = Math.round((ticksToSeconds(item.RunTimeTicks) - resumeSeconds(item)) / 60);
  return left > 0 ? `${left} ${left === 1 ? 'minute' : 'minutes'} left` : 'partly watched';
}

/**
 * Poster or still with titles. Tapping opens the movie or show page, or with `onPlay` plays it
 * (Continue watching, Next up). Press and hold opens the video menu (go to page, mark watched, remove).
 */
export function VideoTile({
  item,
  shape = 'poster',
  width = shape === 'poster' ? 120 : 220,
  onPlay,
  menuContext,
}: {
  item: VideoItem;
  shape?: 'poster' | 'still';
  width?: number;
  onPlay?: () => void;
  menuContext?: VideoMenuContext;
}) {
  const { title, subtitle } = videoTitles(item);
  const actions = videoActions(item, useQueryClient(), menuContext);
  return (
    <Pressable
      onPress={onPlay ?? (() => openVideo(item))}
      onLongPress={() => openVideoMenu(item, menuContext)}
      accessibilityRole="button"
      accessibilityLabel={[title, subtitle, watchState(item), menuContext === 'nextUp' ? 'Next episode' : null].filter(Boolean).join(', ')}
      accessibilityHint={onPlay ? (resumeSeconds(item) > 0 ? 'Resumes playing' : 'Starts playing') : undefined}
      accessibilityActions={actions.map((a) => ({ name: a.label, label: a.label }))}
      onAccessibilityAction={(e) => {
        const a = actions.find((x) => x.label === e.nativeEvent.actionName);
        if (a) runVideoAction(a);
      }}
      style={({ pressed }) => ({ width, opacity: pressed ? 0.7 : 1 })}
    >
      <VideoImage item={item} shape={shape} width={width} />
      <Text numberOfLines={1} style={[type.body, { fontWeight: '600', marginTop: space.sm }]}>
        {title}
      </Text>
      {subtitle ? (
        <Text numberOfLines={1} style={[type.small, { color: colors.textDim, marginTop: space.xs }]}>
          {subtitle}
        </Text>
      ) : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  track: { position: 'absolute', left: 0, right: 0, bottom: 0 },
  watched: { position: 'absolute', top: space.xs, right: space.xs, borderRadius: radius.pill, backgroundColor: colors.scrim },
});
