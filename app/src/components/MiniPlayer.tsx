import { router } from 'expo-router';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useMusicCastDevice } from '../lib/musicCast';
import { player, useCurrentTrack, usePlayer } from '../lib/player';
import { toggleTvVideo, useVideoCast } from '../lib/videoCast';
import { colors, radius, space, type } from '../lib/theme';
import { DJ_SOURCE } from '../lib/dj';
import { DjPicture } from './DjPicture';
import { Artwork, IconButton } from './ui';

/**
 * Sits above the tab bar whenever something is queued (tap to open Now Playing), or while a video plays on
 * the TV with its player closed (tap to reopen the player in the casting view).
 */
export function MiniPlayer() {
  const tvVideo = useVideoCast((s) => s.video);
  return tvVideo ? <VideoOnTv /> : <Music />;
}

/** A video left playing on the TV (DESIGN.md Watch › Player › Cast): artwork, title, "Playing on <TV>", play/pause. */
function VideoOnTv() {
  const v = useVideoCast((s) => s.video);
  const playing = useVideoCast((s) => s.playing);
  const device = useVideoCast((s) => s.device) ?? 'your TV';
  const progress = useVideoCast((s) => (s.video?.cast.duration ? s.position / s.video.cast.duration : 0));
  if (!v) return null;
  const open = () => {
    const { video, position } = useVideoCast.getState();
    if (!video) return;
    // `start`: where to begin if the TV has stopped by the time the player opens.
    router.push({ pathname: '/watch-player', params: { id: video.itemId, tv: '1', start: String(Math.floor(position)) } });
  };
  return (
    <Pressable
      onPress={open}
      style={styles.wrap}
      accessibilityRole="button"
      // "S1 · E2 · Title" is read as "S1 E2, Title" (DESIGN.md, Next episode).
      accessibilityLabel={`Now playing, ${v.title}${v.subtitle ? `, ${v.subtitle.replace(' · ', ' ').split(' · ').join(', ')}` : ''}, playing on ${device}`}
      accessibilityHint="Opens the player."
      accessibilityActions={[{ name: 'toggle', label: playing ? 'Pause' : 'Play' }]}
      onAccessibilityAction={(e) => {
        if (e.nativeEvent.actionName === 'toggle') toggleTvVideo();
      }}
    >
      <View style={styles.row}>
        <Artwork uri={v.art} size={42} placeholderIcon="film-outline" />
        <View style={{ flex: 1 }}>
          <Text style={styles.title} numberOfLines={1}>{v.title}</Text>
          <Text style={styles.artist} numberOfLines={1}>{`Playing on ${device}`}</Text>
        </View>
        <View style={styles.buttons} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <IconButton name={playing ? 'pause' : 'play'} size={28} onPress={toggleTvVideo} label={playing ? 'Pause' : 'Play'} />
        </View>
      </View>
      <View style={styles.track}>
        <View style={[styles.fill, { width: `${Math.min(100, progress * 100)}%` }]} />
      </View>
    </Pressable>
  );
}

function Music() {
  const track = useCurrentTrack();
  const playing = usePlayer((s) => s.playing);
  const progress = usePlayer((s) => (s.duration ? s.position / s.duration : 0));
  const castDevice = useMusicCastDevice();
  const fromDj = usePlayer((s) => s.source === DJ_SOURCE);
  if (!track) return null;

  return (
    <Pressable
      onPress={() => router.push('/player')}
      style={styles.wrap}
      // One button for screen readers, like TrackRow: Play/Pause and Next are its actions (DESIGN.md §2).
      accessibilityRole="button"
      accessibilityLabel={`Now playing, ${track.name}, ${track.artist}${castDevice ? `, playing on ${castDevice}` : ''}`}
      accessibilityHint="Opens Now Playing."
      accessibilityActions={[
        { name: 'toggle', label: playing ? 'Pause' : 'Play' },
        { name: 'next', label: 'Next song' },
      ]}
      onAccessibilityAction={(e) => {
        if (e.nativeEvent.actionName === 'toggle') player.toggle();
        if (e.nativeEvent.actionName === 'next') player.next();
      }}
    >
      <View style={styles.row}>
        {/* The song's own art comes first; the DJ picture only stands in for a DJ song without art (DESIGN.md "DJ picture"). */}
        <Artwork uri={track.imageUrl} size={42} placeholder={fromDj ? <DjPicture size={42} /> : undefined} />
        <View style={{ flex: 1 }}>
          <Text style={styles.title} numberOfLines={1}>{track.name}</Text>
          {/* While casting, the line under the song says where it plays (DESIGN.md §2 "Casting music"). */}
          <Text style={styles.artist} numberOfLines={1}>{castDevice ? `Playing on ${castDevice}` : track.artist}</Text>
        </View>
        {/* Hidden from screen readers: the row's actions do the same, so nothing is heard twice. */}
        <View style={styles.buttons} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <IconButton name={playing ? 'pause' : 'play'} size={28} onPress={player.toggle} label={playing ? 'Pause' : 'Play'} />
          <IconButton name="play-skip-forward" size={24} onPress={player.next} label="Next song" />
        </View>
      </View>
      <View style={styles.track}>
        <View style={[styles.fill, { width: `${Math.min(100, progress * 100)}%` }]} />
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  wrap: {
    marginHorizontal: space.sm,
    marginBottom: space.xs,
    backgroundColor: colors.surfaceRaised,
    borderRadius: radius.md,
    overflow: 'hidden',
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, padding: space.sm, paddingRight: space.md },
  // Same spacing as before they were grouped (the row's gap).
  buttons: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  title: type.rowTitle,
  artist: { ...type.small, color: colors.textDim, marginTop: 1 },
  track: { height: 2, backgroundColor: colors.border },
  fill: { height: 2, backgroundColor: colors.accent },
});
