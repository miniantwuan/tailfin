// Now Playing on the TV (DESIGN.md §9 "Music"; the phone's Now Playing with the remote): the cover at the
// left; at the right where the music comes from (with why the DJ picked it on the same line), the song and artist, the seek bar,
// then one row of icons: Shuffle, Previous, Play/Pause, Next, Repeat, Favorite, Up next, with the focused
// icon's name under the row. The controls never hide.
// First landing: Play/Pause. Back returns to the page that opened it; the music keeps playing.
import { useQueryClient } from '@tanstack/react-query';
import { Image } from 'expo-image';
import { router, useFocusEffect } from 'expo-router';
import { forwardRef, useCallback, useEffect, useRef, useState, type ComponentProps } from 'react';
import { ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, Text, View, type HostInstance } from 'react-native';
import { DjPicture } from '../../components/DjPicture';
import { Artwork, formatDuration, playGlyphStyle } from '../../components/ui';
import { DJ_SOURCE, djReason, useDj } from '../../lib/dj';
import { saveFavorite } from '../../lib/favorites';
import { player, useCurrentTrack, usePlayer } from '../../lib/player';
import { colors, focus, radius, space, tvSafe, tvType } from '../../lib/theme';
import { Ionicons } from '@expo/vector-icons';
import { Ring, TvButton, TvRow, useFocused, usePreferred } from '../components/Focus';
import { MusicNotice } from '../components/MusicNotice';
import { artPx } from '../components/MusicTile';
import { TvMessage } from '../components/States';
import { TvPanel } from '../components/TvPanel';
import { FocusGuide } from '../components/TvShelf';
import { handFocusBack } from '../lib/focus';
import { notice, nowPlayingScreen } from '../lib/music';
import { goToSection } from '../lib/nav';
import { useRemote } from '../lib/remote';

const ART = 300;
const STEP = 10;
/** While Left or Right is held on the seek bar: one more step this often. */
const HELD_EVERY_MS = 300;
/** Toggle labels name the state (DESIGN.md §2). */
const REPEAT_LABEL = { none: 'Repeat off', all: 'Repeat all', single: 'Repeat this song' } as const;
/** How many upcoming songs Up next lists. */
const UP_NEXT_ROWS = 30;

export default function TvNowPlaying() {
  const track = useCurrentTrack();
  const playing = usePlayer((s) => s.playing);
  const buffering = usePlayer((s) => s.buffering);
  const repeat = usePlayer((s) => s.repeat);
  const shuffle = usePlayer((s) => s.shuffle);
  const source = usePlayer((s) => s.source);
  const qc = useQueryClient();
  const favPending = useRef(false);
  const [queueOpen, setQueueOpen] = useState(false);
  const queueButton = useRef<HostInstance>(null);
  const closeQueue = useCallback(() => handFocusBack(() => queueButton.current, () => setQueueOpen(false)), []);

  // In front: a second Select on a song or the pill doesn't open another one on top (lib/music).
  useFocusEffect(
    useCallback(() => {
      nowPlayingScreen.showing = true;
      return () => {
        nowPlayingScreen.showing = false;
      };
    }, []),
  );
  const playButton = useRef<HostInstance>(null);
  const [focusLabel, setFocusLabel] = useState<string | undefined>(undefined);

  if (!track) {
    return (
      <TvMessage icon="musical-notes" title="Nothing is playing" detail="Pick something from Home or Library.">
        <TvButton title="Back" preferred onPress={() => (router.canGoBack() ? router.back() : goToSection('home'))} />
      </TvMessage>
    );
  }
  const fromDj = source === DJ_SOURCE;
  const reason = fromDj ? djReason(track.id) : undefined;

  const toggleFavorite = async () => {
    if (favPending.current) return;
    favPending.current = true;
    try {
      await saveFavorite(qc, track.id, !track.isFavorite);
    } catch {
      notice("Couldn't update favorites. Check your connection to Jellyfin and try again.");
    } finally {
      favPending.current = false;
    }
  };

  return (
    <View style={styles.screen}>
      {/* The phone's backdrop: the cover, blurred, under the scrim. Words over it are `text` (§9). */}
      {track.imageUrl ? <Image source={{ uri: track.imageUrl }} style={StyleSheet.absoluteFill} blurRadius={60} contentFit="cover" accessible={false} /> : null}
      <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.scrim }]} />

      <View style={styles.body}>
        <View accessible={false} importantForAccessibility="no-hide-descendants">
          <Artwork uri={track.imageUrl ? track.imageUrl.replace(/fill(Height|Width)=\d+/g, (m, side) => `fill${side}=${artPx(ART)}`) : undefined} size={ART} placeholder={fromDj ? <DjPicture size={ART} /> : undefined} />
        </View>
        <View style={styles.column}>
          <View accessible accessibilityRole="header" accessibilityLabel={fromDj ? 'Playing from DJ' : `${source ? 'Playing from' : 'Now playing'} ${source ?? track.album ?? ''}`.trim()}>
            <Text style={styles.caption}>{source ? 'Playing from' : 'Now playing'}</Text>
          </View>
          {/* The DJ's reason sits on the DJ's own line, after its name (owner, on the Shield, 2026-12-25). */}
          <View style={styles.source}>
            {fromDj ? <DjPicture size={24} /> : null}
            <Text style={[tvType.body, { fontWeight: '700', flexShrink: reason ? 0 : 1 }]} numberOfLines={1} accessible={false} importantForAccessibility="no">
              {fromDj ? 'DJ' : (source ?? track.album ?? '')}
            </Text>
            {reason ? (
              <Text style={[styles.caption, { flexShrink: 1, marginLeft: space.xs }]} accessibilityLabel={`Why the DJ picked this: ${reason}${/[.!?]$/.test(reason) ? '' : '.'}`} numberOfLines={1}>
                {reason}
              </Text>
            ) : null}
          </View>

          <Text style={[tvType.title, { marginTop: space.lg }]} numberOfLines={2}>
            {track.name}
          </Text>
          <Text style={[tvType.heading, { fontWeight: '400', marginTop: space.xs }]} numberOfLines={1}>
            {track.artist}
          </Text>

          <SeekBar />

          {/* One row of icons, the usual music-player order (owner, 2026-12-25): Up next is four
              presses from Play/Pause, everything else fewer. Coming down from the seek bar lands on Play/Pause, not the nearest icon. */}
          <FocusGuide autoFocus {...(Platform.isTV && playButton.current ? { destinations: [playButton.current] } : null)} style={styles.transport}>
            <ControlIcon icon="shuffle" label={shuffle ? 'Shuffle on' : 'Shuffle off'} on={shuffle} onFocusLabel={setFocusLabel} onPress={() => player.toggleShuffle()} />
            <ControlIcon icon="play-skip-back" label="Previous" onFocusLabel={setFocusLabel} onPress={() => player.previous()} />
            <ControlIcon ref={playButton} icon={playing ? 'pause' : 'play'} label={playing ? 'Pause' : 'Play'} primary preferred busy={buffering && !playing} onFocusLabel={setFocusLabel} onPress={() => player.toggle()} />
            <ControlIcon icon="play-skip-forward" label="Next" onFocusLabel={setFocusLabel} onPress={() => player.next()} />
            <ControlIcon icon="repeat" label={REPEAT_LABEL[repeat]} on={repeat !== 'none'} badge={repeat === 'single' ? '1' : undefined} onFocusLabel={setFocusLabel} onPress={() => player.cycleRepeat()} />
            <View style={{ width: space.sm }} />
            <ControlIcon ref={queueButton} icon="list" label="Up next" onFocusLabel={setFocusLabel} onPress={() => setQueueOpen(true)} />
            <ControlIcon icon={track.isFavorite ? 'heart' : 'heart-outline'} label={track.isFavorite ? 'Favorited' : 'Favorite'} on={Boolean(track.isFavorite)} onFocusLabel={setFocusLabel} onPress={toggleFavorite} />
          </FocusGuide>
          {/* Names the icon under the ring, and its state ("Shuffle on"), so no icon has to be guessed. */}
          <Text style={[styles.caption, { marginTop: space.sm, minHeight: 20 }]} accessible={false} importantForAccessibility="no">
            {focusLabel ?? ' '}
          </Text>
        </View>
      </View>
      <MusicNotice />
      {queueOpen ? <UpNextPanel onClose={closeQueue} /> : null}
    </View>
  );
}

/** The seek bar: focusable; Left and Right move 10 seconds while it has focus (they don't leave it). */
const CONTROL = 44;
const CONTROL_PRIMARY = 56;
const ON_OUTLINE = 2;
const ON_DOT = 6;
const BADGE = 20;

/**
 * One Now Playing control: a round icon. Focused, it fills with `text` like every TV button; Play/Pause,
 * the primary, keeps `accent` and gains the ring (§9 Focus). A switch that is on (Shuffle, Repeat, Favorite)
 * shows it without relying on colour: an outline round the button, a dot under the icon, and its spoken
 * and written label ("Shuffle on"). Repeat one adds a "1".
 */
const ControlIcon = forwardRef<
  HostInstance,
  {
    icon: ComponentProps<typeof Ionicons>['name'];
    label: string;
    on?: boolean;
    badge?: string;
    primary?: boolean;
    preferred?: boolean;
    busy?: boolean;
    onFocusLabel: (label: string | undefined) => void;
    onPress: () => void;
  }
>(function ControlIcon({ icon, label, on, badge, primary, preferred, busy, onFocusLabel, onPress }, ref) {
  const f = useFocused();
  const own = usePreferred(ref, preferred);
  // The caption follows the label while the ring is here (Shuffle off -> Shuffle on).
  useEffect(() => {
    if (f.focused) onFocusLabel(label);
  }, [f.focused, label, onFocusLabel]);
  const size = primary ? CONTROL_PRIMARY : CONTROL;
  const fg = primary ? colors.accentText : f.focused ? colors.bg : on ? colors.accent : colors.text;
  return (
    <Pressable
      android_disableSound
      ref={own}
      hasTVPreferredFocus={preferred}
      onFocus={f.onFocus}
      onBlur={() => {
        f.onBlur();
        onFocusLabel(undefined);
      }}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
    >
      <Ring focused={Boolean(primary) && f.focused} radius={size / 2}>
        <View
          style={{
            width: size,
            height: size,
            borderRadius: size / 2,
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: primary ? colors.accent : f.focused ? colors.text : colors.surfaceRaised,
            borderWidth: on ? ON_OUTLINE : 0,
            borderColor: f.focused ? colors.bg : colors.accent,
          }}
        >
          {busy ? <ActivityIndicator color={fg} /> : <Ionicons name={icon} size={primary ? 28 : 22} color={fg} style={icon === 'play' ? playGlyphStyle(primary ? 28 : 22) : undefined} />}
          {on ? <View style={{ position: 'absolute', bottom: space.xs, width: ON_DOT, height: ON_DOT, borderRadius: ON_DOT / 2, backgroundColor: fg }} /> : null}
          {badge ? <Text style={[tvType.label, { position: 'absolute', top: -space.xs, right: -space.xs, minWidth: BADGE, height: BADGE, lineHeight: BADGE, borderRadius: BADGE / 2, overflow: 'hidden', textAlign: 'center', fontWeight: '700', color: colors.accentText, backgroundColor: colors.accent }]}>{badge}</Text> : null}
        </View>
      </Ring>
    </Pressable>
  );
});

function SeekBar() {
  const position = usePlayer((s) => s.position);
  const duration = usePlayer((s) => s.duration);
  const f = useFocused();
  const focused = useRef(false);
  // A tap moves 10 s. A held key is reported once when the hold starts and once on release (lib/remote), so
  // it keeps stepping in between on a timer.
  const repeat = useRef<ReturnType<typeof setInterval> | null>(null);
  const stop = () => {
    if (repeat.current) clearInterval(repeat.current);
    repeat.current = null;
  };
  useEffect(() => stop, []);
  useRemote(({ key, held, released }) => {
    if (key !== 'left' && key !== 'right') return;
    if (held && released) return stop();
    if (!focused.current) return;
    const step = () => {
      const s = usePlayer.getState();
      player.seek(Math.max(0, Math.min(Math.max(0, s.duration - 1), s.position + (key === 'right' ? STEP : -STEP))));
    };
    step();
    if (held) {
      stop();
      repeat.current = setInterval(() => (focused.current ? step() : stop()), HELD_EVERY_MS);
    }
  });
  const at = duration > 0 ? Math.min(1, Math.max(0, position / duration)) : 0;
  return (
    <FocusGuide trapFocusLeft trapFocusRight style={{ marginTop: space.xl, marginHorizontal: -space.md }}>
      <Pressable
        android_disableSound
        onFocus={() => {
          focused.current = true;
          f.onFocus();
        }}
        onBlur={() => {
          focused.current = false;
          stop();
          f.onBlur();
        }}
        onPress={() => player.toggle()}
        accessibilityRole="adjustable"
        accessibilityLabel="Position"
        accessibilityValue={{ text: `${formatDuration(position)} of ${formatDuration(duration)}` }}
        style={[styles.seek, { borderColor: f.focused ? colors.text : 'transparent' }]}
      >
        <View style={styles.track}>
          <View style={[styles.fill, { width: `${at * 100}%` }]} />
          {f.focused ? <View style={[styles.knob, { left: `${at * 100}%` }]} /> : null}
        </View>
        <View style={styles.times}>
          <Text style={styles.caption}>{formatDuration(position)}</Text>
          {f.focused ? <Text style={styles.caption}>Left and Right move 10 seconds</Text> : null}
          <Text style={styles.caption}>{duration > 0 ? `\u2212${formatDuration(Math.max(0, duration - position))}` : ''}</Text>
        </View>
      </Pressable>
    </FocusGuide>
  );
}

/** Up next: the songs that follow, in a panel at the right. Select jumps to a song; Back closes. */
function UpNextPanel({ onClose }: { onClose: () => void }) {
  const queue = usePlayer((s) => s.queue);
  const index = usePlayer((s) => s.index);
  const fromDj = usePlayer((s) => s.source === DJ_SOURCE);
  const nothingLeft = useDj((s) => s.nothingLeft);
  const upcoming = queue.slice(index + 1, index + 1 + UP_NEXT_ROWS);
  const more = queue.length - index - 1 - upcoming.length;
  const note = fromDj
    ? nothingLeft
      ? 'Nothing left to play. Change your music taste on your phone to bring some back.'
      : 'The DJ keeps adding songs.'
    : more > 0
      ? `And ${more} more`
      : undefined;
  return (
    <TvPanel title="Up next" note={note} onClose={onClose} width={420}>
      <ScrollView style={{ marginTop: space.md }} contentContainerStyle={{ paddingBottom: space.lg }}>
        {upcoming.length ? (
          upcoming.map((t, i) => (
            <TvRow
              key={t.uid}
              label={t.name}
              detail={t.artist}
              preferred={i === 0}
              accessibilityHint="Plays this song now"
              onPress={() => {
                player.skipTo(index + 1 + i);
                onClose();
              }}
            />
          ))
        ) : (
          <>
            <Text style={[tvType.body, { paddingHorizontal: space.lg, marginBottom: space.lg }]}>Nothing else is queued.</Text>
            <TvButton title="Close" preferred onPress={onClose} />
          </>
        )}
      </ScrollView>
    </TvPanel>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  body: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: space.xxl + space.lg, paddingHorizontal: tvSafe.horizontal, paddingVertical: tvSafe.vertical },
  column: { flex: 1 },
  // Over the blurred cover every word is `text`, never `textDim` (§9).
  caption: { ...tvType.label, color: colors.text },
  source: { flexDirection: 'row', alignItems: 'center', gap: space.sm, marginTop: space.xs },
  transport: { flexDirection: 'row', alignItems: 'center', gap: space.md, marginTop: space.md },
  seek: { borderWidth: focus.ring, borderRadius: radius.md, paddingHorizontal: space.md, paddingVertical: space.sm },
  track: { height: space.xs, borderRadius: radius.pill, backgroundColor: colors.border, justifyContent: 'center' },
  fill: { height: space.xs, borderRadius: radius.pill, backgroundColor: colors.accent },
  knob: { position: 'absolute', width: space.lg, height: space.lg, marginLeft: -space.sm, borderRadius: radius.pill, backgroundColor: colors.text },
  times: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: space.sm },
});

export { TvScreenError as ErrorBoundary } from '../components/TvScreenError';
