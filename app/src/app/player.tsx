import { Ionicons } from '../components/Icon';
import { useQueryClient } from '@tanstack/react-query';
import { Image } from 'expo-image';
import { router, useNavigation } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { Alert, Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { SeekBar } from '../components/SeekBar';
import { openTrackMenu } from '../components/TrackMenu';
import { Artwork, BackingSpinner, IconButton } from '../components/ui';
import { PlayOnTvButton, usePlayOnTvShown } from '../components/PlayOnTvButton';
import { LyricsView } from '../components/LyricsView';
import { SleepBadge } from '../components/SleepBadge';
import { useSleepTimer } from '../lib/sleepTimer';
import { saveFavorite } from '../lib/favorites';
import { player, useCurrentTrack, usePlayer } from '../lib/player';
import { useMusicCast } from '../lib/musicCast';
import { DJ_SOURCE, djReason } from '../lib/dj';
import { DjPicture } from '../components/DjPicture';
import { ScreenToastHost } from '../components/Toast';
import { dislikeSong, undislikeSong, useSongDisliked } from '../lib/taste';
import { twuanflixConfigured } from '../lib/twuanflix';
import { colors, radius, readableWidth, space, touch, type } from '../lib/theme';

const MIN_ART = 96;
/** Toggle labels name the state (DESIGN.md §2). */
const REPEAT_LABEL = { none: 'Repeat off', all: 'Repeat all', single: 'Repeat this song' } as const;

export default function NowPlaying() {
  const track = useCurrentTrack();
  const playing = usePlayer((s) => s.playing);
  const buffering = usePlayer((s) => s.buffering);
  const repeat = usePlayer((s) => s.repeat);
  const shuffle = usePlayer((s) => s.shuffle);
  const source = usePlayer((s) => s.source);
  const sleep = useSleepTimer();
  const queue = usePlayer((s) => s.queue);
  const index = usePlayer((s) => s.index);
  const { width, height } = useWindowDimensions();
  const upNext = queue[index + 1];
  const remaining = queue.length - index - 1;
  const qc = useQueryClient();
  const navigation = useNavigation();
  const favPending = useRef(false);
  const dislikePending = useRef(false);
  const insets = useSafeAreaInsets();
  // Your music taste: the thumbs-down beside the heart (with a Twuanflix server only).
  const tasteOn = twuanflixConfigured();
  const disliked = useSongDisliked(tasteOn ? track?.id : undefined);
  // Leave room for the Up next list on shorter phones.
  // The artwork fills whatever height the controls leave, so there's no empty band on tall or short phones.
  const [artArea, setArtArea] = useState(0);
  // Lyrics in place of the artwork; stays on from song to song while open (hidden for songs without).
  const [showLyrics, setShowLyrics] = useState(false);
  const playOnTvShown = usePlayOnTvShown();
  // "Living Room TV" once the music plays there (DESIGN.md §2 "Casting music").
  const castDevice = useMusicCast((s) => (s.live ? s.device : null));
  const moving = useMusicCast((s) => s.moving);
  const movingTo = useMusicCast((s) => s.device) ?? 'your TV';
  const movingLabel = moving === 'to' ? `Moving to ${movingTo}` : moving === 'back' ? 'Moving back to this phone' : null;
  const art = Math.min(width - space.xl * 2, 480, artArea - space.lg);
  // Very little room (small phone, large text): hide the artwork rather than overlap the title.
  const showArt = art >= MIN_ART;

  // Close if the queue was cleared while this screen was open.
  useEffect(() => {
    if (!track && router.canGoBack()) router.back();
  }, [track]);
  if (!track) return null;
  // Why the DJ picked this song: its own line above the title ("Similar to Radiohead"), kept while casting.
  const fromDj = source === DJ_SOURCE;
  const reason = fromDj ? djReason(track.id) : undefined;

  const toggleFavorite = async () => {
    if (favPending.current) return; // ignore a second tap while saving
    favPending.current = true;
    try {
      await saveFavorite(qc, track.id, !track.isFavorite);
    } catch {
      Alert.alert("Couldn't update favorites", 'Check your connection to Jellyfin and try again.');
    } finally {
      favPending.current = false;
    }
  };

  // Dislikes the playing song (skipping it when it plays from the DJ, a mix, radio or Shuffle all); tapping
  // again while it still shows undoes it (DESIGN.md "Dislike shortcuts").
  const toggleDislike = async () => {
    if (dislikePending.current) return;
    dislikePending.current = true;
    try {
      if (disliked) await undislikeSong(track);
      else await dislikeSong(track, { skip: true });
    } finally {
      dislikePending.current = false;
    }
  };

  const goTo = (path: string) => {
    router.back();
    router.push(path as never);
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      {/* Blurred artwork backdrop */}
      {track.imageUrl && (
        <Image source={{ uri: track.imageUrl }} style={StyleSheet.absoluteFill} blurRadius={60} contentFit="cover" />
      )}
      <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.scrim }]} />

      <SafeAreaView style={styles.container}>
        <View style={styles.topBar}>
          <IconButton name="chevron-down" label="Close" onPress={() => router.back()} size={28} />
          {/* Balances the Play on TV button, so the header stays centred over the artwork. */}
          {playOnTvShown && <View style={{ width: touch.min }} />}
          <View
            style={{ flex: 1, marginHorizontal: playOnTvShown ? space.sm : space.md }}
            accessible
            accessibilityRole="header"
            accessibilityLabel={
              (castDevice
                ? `Playing on ${castDevice}.`
                : fromDj
                ? 'Playing from DJ.'
                : `${source ? 'Playing from' : 'Now playing'} ${source ?? track.album ?? ''}`.trim()) +
              // No minutes here: this label isn't refreshed as time passes (the menu row has them).
              (sleep.endOfSongUid ? ' Sleep timer: end of this song.' : sleep.endsAt ? ' Sleep timer on.' : '')
            }
          >
            <Text style={styles.topCaption}>{castDevice ? 'Playing on' : source ? 'Playing from' : 'Now playing'}</Text>
            {fromDj && !castDevice ? (
              // The DJ is a named source, so it gets the 24pt mark before "DJ" (DESIGN.md "DJ picture").
              <View style={styles.djLine}>
                <DjPicture size={DJ_MARK} />
                <Text style={styles.topLabel} numberOfLines={1}>
                  DJ
                </Text>
              </View>
            ) : (
              <Text style={styles.topLabel} numberOfLines={1}>
                {castDevice ?? (source ?? track.album ?? '')}
              </Text>
            )}
            <SleepBadge />
          </View>
          {/* AirPlay and Chromecast in one button and picker (it also starts looking for Chromecasts). */}
          <PlayOnTvButton />
          <IconButton name="ellipsis-horizontal" label="More" onPress={() => openTrackMenu(track, { fromPlayer: true })} />
        </View>

        <View style={styles.artArea} onLayout={(e) => setArtArea(e.nativeEvent.layout.height)}>
          {showLyrics && track.hasLyrics ? (
            <LyricsView key={track.id} trackId={track.id} onClose={() => setShowLyrics(false)} />
          ) : (
            artArea > 0 && showArt && <Artwork uri={track.imageUrl} size={art} style={styles.artShadow} />
          )}
        </View>

        {/* Its own full-width line above the title, not beside the buttons (DESIGN.md "Why the DJ picked a song"). */}
        {reason ? (
          <Text style={styles.reason} accessibilityLabel={`Why the DJ picked this: ${reason}${/[.!?]$/.test(reason) ? '' : '.'}`}>
            {reason}
          </Text>
        ) : null}
        <View style={[styles.meta, reason ? { marginTop: space.xs } : null]}>
          <View style={{ flex: 1 }}>
            <Text style={styles.title} numberOfLines={1}>{track.name}</Text>
            <Text
              style={styles.artist}
              numberOfLines={1}
              onPress={track.artistId ? () => goTo(`/artist/${track.artistId}`) : undefined}
            >
              {track.artist}
            </Text>
          </View>
          {track.hasLyrics && (
            <IconButton
              name="document-text-outline"
              active={showLyrics}
              label="Lyrics"
              onPress={() => setShowLyrics(!showLyrics)}
              size={26}
              color={colors.textDim}
            />
          )}
          {tasteOn && (
            // The filled shape carries the state, like the heart; `text`, never accent (disliking isn't a positive state).
            <IconButton
              name={disliked ? 'thumbs-down' : 'thumbs-down-outline'}
              color={colors.text}
              label={disliked ? 'Disliked' : 'Dislike song'}
              selected={disliked}
              onPress={toggleDislike}
              size={28}
            />
          )}
          {/* Not a dot toggle: the filled heart is its own non-colour mark. */}
          <IconButton
            name={track.isFavorite ? 'heart' : 'heart-outline'}
            color={track.isFavorite ? colors.accent : colors.text}
            label={track.isFavorite ? 'Favorited' : 'Favorite'}
            onPress={toggleFavorite}
            size={28}
          />
        </View>

        {/* While scrubbing, stop the swipe-down-to-close gesture from taking over. */}
        <SeekBar onDragChange={(d) => navigation.setOptions({ gestureEnabled: !d })} />

        <View style={styles.controls}>
          <IconButton name="shuffle" active={shuffle} label={shuffle ? 'Shuffle on' : 'Shuffle off'} onPress={player.toggleShuffle} color={colors.textDim} />
          <IconButton name="play-skip-back" label="Previous" onPress={player.previous} size={36} />
          <View style={styles.playButton}>
            {movingLabel || (buffering && !playing) ? (
              // Its own centred layer, so the spinner sits exactly in the middle of the button both ways.
              <View style={[StyleSheet.absoluteFill, styles.center]}>
                <BackingSpinner color={colors.bg} accessibilityLabel={movingLabel ?? undefined} />
              </View>
            ) : (
              <IconButton name={playing ? 'pause' : 'play'} label={playing ? 'Pause' : 'Play'} onPress={player.toggle} size={38} color={colors.bg} backed />
            )}
          </View>
          <IconButton name="play-skip-forward" label="Next" onPress={player.next} size={36} />
          <View>
            <IconButton
              name="repeat"
              active={repeat !== 'none'}
              label={REPEAT_LABEL[repeat]}
              onPress={player.cycleRepeat}
              color={colors.textDim}
            />
            {repeat === 'single' && (
              // The label already says "Repeat this song", so screen readers skip the badge.
              <Text style={styles.repeatOne} accessibilityElementsHidden importantForAccessibility="no">
                1
              </Text>
            )}
          </View>
        </View>
        {/* While the queue moves to the TV or back, say why the spinner is there (DESIGN.md §2 "Casting music"). */}
        {/* The line's height is kept while connected to a TV, so Now Playing doesn't jump when it appears. */}
        {movingLabel || moving !== null || movingTo !== 'your TV' ? (
          <Text style={styles.moving} numberOfLines={1} accessibilityLiveRegion="polite">
            {movingLabel ?? ' '}
          </Text>
        ) : null}

        {/* One button for the queue: shows what's next without leaving empty space when the album is nearly done. */}
        <Pressable
          onPress={() => router.push('/queue')}
          accessibilityRole="button"
          accessibilityLabel={upNext ? `Queue. Up next: ${upNext.name} by ${upNext.artist}` : 'Queue'}
          style={({ pressed }) => [styles.queueButton, pressed && { opacity: 0.6 }]}
        >
          <Ionicons name="list" size={20} color={colors.text} />
          <View style={{ flex: 1 }}>
            <Text style={styles.queueTitle} numberOfLines={1}>{upNext ? `Up next: ${upNext.name}` : 'Queue'}</Text>
            <Text style={styles.queueSub} numberOfLines={1}>
              {upNext ? (remaining > 1 ? `${upNext.artist} · ${remaining - 1} more after this` : upNext.artist) : 'Nothing else queued'}
            </Text>
          </View>
          <Ionicons name="chevron-forward" size={18} color={colors.textDim} />
        </Pressable>
      </SafeAreaView>
      {/* Now Playing is a native modal, so it draws its own Toast over the bottom of the screen. */}
      <ScreenToastHost id="player" bottom={insets.bottom} />
    </View>
  );
}

/** The DJ mark on the source line (DESIGN.md "DJ picture"). */
const DJ_MARK = 24;

const styles = StyleSheet.create({
  // A centred column on tablets, so the title, seek bar and buttons don't stretch across a wide screen.
  container: { flex: 1, paddingHorizontal: space.xl, width: '100%', maxWidth: readableWidth, alignSelf: 'center' },
  artArea: { flex: 1, alignItems: 'center', justifyContent: 'center', marginTop: space.md },
  topBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: space.sm },
  topCaption: { ...type.small, color: colors.textDim, textAlign: 'center' },
  topLabel: { ...type.label, color: colors.text, fontWeight: '600', textAlign: 'center' },
  djLine: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: space.sm },
  reason: { ...type.label, marginTop: space.md },
  artShadow: { shadowColor: colors.shadow, shadowOpacity: 0.5, shadowRadius: 24, shadowOffset: { width: 0, height: 12 }, elevation: 12 },
  meta: { flexDirection: 'row', alignItems: 'center', marginTop: space.md, marginBottom: space.md },
  title: { color: colors.text, fontSize: 22, fontWeight: '800' },
  artist: { color: colors.textDim, fontSize: 17, marginTop: space.xs },
  controls: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: space.lg },
  playButton: {
    width: 72,
    height: 72,
    borderRadius: 36,
    backgroundColor: colors.text,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // 10pt: an allowed exception (DESIGN.md §1), a badge on the repeat icon.
  repeatOne: { position: 'absolute', right: -2, top: -2, color: colors.accent, fontSize: 10, fontWeight: '800' },
  queueButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    marginTop: space.xl,
    marginBottom: space.md,
    padding: space.md,
    borderRadius: radius.md,
    backgroundColor: colors.onArtwork,
  },
  center: { alignItems: 'center', justifyContent: 'center' },
  moving: { ...type.label, color: colors.text, textAlign: 'center', marginTop: space.md },
  queueTitle: { ...type.label, color: colors.text, fontWeight: '600' },
  queueSub: { ...type.small, color: colors.textDim },
});

// If this screen crashes, show a fallback here instead of losing the whole app.
export { ErrorBoundary } from '../components/ScreenError';
