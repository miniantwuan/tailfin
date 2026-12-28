// One episode on the TV show page: still (with progress and watched mark), "3. Title", length and two
// lines of the overview. Focused like every list row (§9): `text` fill, words in `bg`.
import { forwardRef } from 'react';
import { Pressable, StyleSheet, Text, View, type HostInstance } from 'react-native';
import { VideoImage, watchState } from '../../components/VideoTile';
import type { VideoItem } from '../../lib/jellyfin';
import { colors, radius, space, tvType } from '../../lib/theme';
import { resumeSeconds, runtime } from '../../lib/watch';
import { TvIconButton, useFocused } from './Focus';

export const EpisodeRow = forwardRef<HostInstance, { episode: VideoItem; onPress: () => void; onLongPress?: () => void; /** Opens the episode's menu (the button at the right of the row). */ onMore?: () => void; /** The menu button, so the menu can open beside it. */ moreRef?: (v: HostInstance | null) => void; onFocus?: () => void }>(function EpisodeRow(
  { episode: e, onPress, onLongPress, onMore, moreRef, onFocus },
  ref,
) {
  const f = useFocused();
  const time = runtime(e.RunTimeTicks);
  const title = `${e.IndexNumber != null ? `${e.IndexNumber}. ` : ''}${e.Name}`;
  const fg = f.focused ? colors.bg : colors.text;
  const dim = f.focused ? colors.bg : colors.textDim;
  return (
    <View style={styles.line}>
    <Pressable android_disableSound
      ref={ref}
      onPress={onPress}
      onLongPress={onLongPress}
      onFocus={() => {
        f.onFocus();
        onFocus?.();
      }}
      onBlur={f.onBlur}
      accessibilityRole="button"
      accessibilityLabel={[title, time, watchState(e)].filter(Boolean).join(', ')}
      accessibilityHint={resumeSeconds(e) > 0 ? 'Resumes playing' : 'Starts playing'}
      style={[styles.row, { flex: 1 }, { backgroundColor: f.focused ? colors.text : 'transparent' }]}
    >
      <View accessible={false} importantForAccessibility="no-hide-descendants">
        <VideoImage item={e} shape="still" width={176} />
      </View>
      <View style={{ flex: 1 }}>
        <Text style={[tvType.rowTitle, { color: fg }]} numberOfLines={2}>
          {title}
        </Text>
        {time ? <Text style={[tvType.label, { color: dim }]}>{time}</Text> : null}
        {e.Overview ? (
          <Text style={[tvType.label, { color: dim, marginTop: space.xs }]} numberOfLines={2}>
            {e.Overview}
          </Text>
        ) : null}
      </View>
    </Pressable>
    {/* Right of the row: the episode's menu (Mark watched, Remove from Continue watching), so nothing needs a hold (§9). */}
    {onMore ? <TvIconButton ref={moreRef} icon="ellipsis-horizontal" label={`More options, ${title}`} onPress={onMore} onFocus={onFocus} /> : null}
    </View>
  );
});

const styles = StyleSheet.create({
  // The button stays inside the safe margin (the list itself reaches 8 dp into it for the rows' fill).
  line: { flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingRight: space.sm },
  row: { flexDirection: 'row', gap: space.lg, padding: space.sm, borderRadius: radius.md, alignItems: 'center' },
});
