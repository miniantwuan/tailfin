import { Ionicons } from './Icon';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { router } from 'expo-router';
import { useState } from 'react';
import { Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import { DJ_SOURCE, EmptyDjError, noteDjSettingsChanged, nothingLeftAlert, NothingLeftError, startDj, useDj } from '../lib/dj';
import { usePlayer } from '../lib/player';
import { saveFailed } from '../lib/taste';
import { imageUrl, type Item } from '../lib/jellyfin';
import { twuanflix, type DjMode, type DjMood, type DjSettings, type Mix } from '../lib/twuanflix';
import { colors, radius, space, type } from '../lib/theme';
import { DjPicture } from './DjPicture';
import { Artwork, BackingSpinner, Chip, playGlyphStyle } from './ui';

/** Up to four different album covers from a mix, as one square. */
export function MixArtwork({ tracks, size }: { tracks: Item[]; size: number }) {
  const covers: string[] = [];
  const albums = new Set<string>();
  for (const t of tracks) {
    const key = t.AlbumId ?? t.Id;
    // imageUrl always returns a URL, so only count songs that really have art.
    if (albums.has(key) || !(t.ImageTags?.Primary || t.AlbumPrimaryImageTag)) continue;
    albums.add(key);
    covers.push(imageUrl(t, size)!); // each cell is half the size: `size` px is 2x for sharp covers
    if (covers.length === 4) break;
  }
  const single = tracks.find((t) => t.ImageTags?.Primary || t.AlbumPrimaryImageTag);
  return <Collage covers={covers} single={single ? imageUrl(single, size * 2) : undefined} width={size} height={size} />;
}

/**
 * Four covers in a 2×2 grid; with fewer than four, one cover filling the space; with none, the
 * `Artwork` placeholder. Used by mixes (square) and music genres (16:9 cards, square page art).
 */
export function Collage({ covers, single, width, height }: { covers: string[]; single?: string; width: number; height: number }) {
  if (covers.length < 4) {
    return <Artwork uri={single ?? covers[0]} size={width} style={{ height }} placeholderIcon="musical-notes" />;
  }
  return (
    <View style={[styles.grid, { width, height, borderRadius: radius.md, overflow: 'hidden' }]}>
      {covers.map((uri) => (
        <Artwork key={uri} uri={uri} size={width / 2} style={{ height: height / 2, borderRadius: 0 }} />
      ))}
    </View>
  );
}

/** A daily mix / Discover tile on Home. */
export function MixCard({ mix, size = 150 }: { mix: Mix; size?: number }) {
  return (
    <Pressable
      onPress={() => router.push(`/mix/${mix.id}`)}
      accessibilityRole="button"
      accessibilityLabel={`${mix.title}. ${mix.subtitle}`}
      style={({ pressed }) => ({ width: size, opacity: pressed ? 0.7 : 1 })}
    >
      <MixArtwork tracks={mix.tracks} size={size} />
      <Text numberOfLines={1} style={styles.title}>
        {mix.title}
      </Text>
      <Text numberOfLines={2} style={styles.subtitle}>
        {mix.subtitle}
      </Text>
    </Pressable>
  );
}

/** Whether this person has seen Your music taste (/api/me tasteSeen): the first DJ tap opens it instead. */
export const ME_TASTE_KEY = ['me', 'tasteSeen'];
const DJ_SETTINGS_KEY = ['dj', 'settings'];

const MODES: { key: DjMode; label: string }[] = [
  { key: 'familiar', label: 'Familiar' },
  { key: 'mixed', label: 'Mixed' },
  { key: 'discover', label: 'Discover' },
];
const MOODS: { key: DjMood; label: string; spoken?: string }[] = [
  { key: 'any', label: 'Any', spoken: 'Any mood' },
  { key: 'chill', label: 'Chill' },
  { key: 'upbeat', label: 'Upbeat' },
];

/**
 * Taps on the DJ (DESIGN.md "The DJ card", "First DJ tap"): the first time, Your music taste opens instead
 * of playing; after that the set starts and Now Playing opens.
 */
export async function tapDj(firstTimeKnown: boolean | undefined) {
  if (firstTimeKnown === false) {
    router.push({ pathname: '/music-taste', params: { first: '1' } });
    return;
  }
  try {
    await startDj();
  } catch (err) {
    if (err instanceof NothingLeftError) nothingLeftAlert();
    else if (err instanceof EmptyDjError) Alert.alert('Nothing to play yet', 'Play some music first, and the DJ will learn what you like.');
    else Alert.alert("Couldn't start the DJ", 'Check your connection and try again.');
  }
}

/**
 * The DJ card (DESIGN.md "The DJ card"): full width at the top of "Made for you". The top row is one
 * button (picture, "DJ" / "Nonstop music", the round Play) that starts a fresh set, even while the DJ is
 * already playing; under it the two choices, saved per person.
 */
export function DjCard() {
  const [loading, setLoading] = useState(false);
  const qc = useQueryClient();
  const me = useQuery({ queryKey: ME_TASTE_KEY, queryFn: twuanflix.me, staleTime: 10 * 60_000 });
  const settings = useQuery({ queryKey: DJ_SETTINGS_KEY, queryFn: twuanflix.djSettings, staleTime: 10 * 60_000 });
  const djPlaying = usePlayer((s) => s.source === DJ_SOURCE);
  const pending = useDj((s) => s.pendingChange);
  const mode = settings.data?.mode ?? 'mixed';
  const mood = settings.data?.mood ?? 'any';

  const start = async () => {
    setLoading(true);
    try {
      await tapDj(me.data?.tasteSeen);
    } finally {
      setLoading(false);
    }
  };
  const change = async (patch: Partial<DjSettings>) => {
    const before = settings.data ?? { mode, mood };
    if ((patch.mode ?? before.mode) === before.mode && (patch.mood ?? before.mood) === before.mood) return;
    Haptics.selectionAsync().catch(() => undefined);
    qc.setQueryData<DjSettings>(DJ_SETTINGS_KEY, { ...before, ...patch });
    try {
      qc.setQueryData<DjSettings>(DJ_SETTINGS_KEY, await twuanflix.setDjSettings(patch));
      noteDjSettingsChanged();
    } catch {
      qc.setQueryData<DjSettings>(DJ_SETTINGS_KEY, before);
      saveFailed();
    }
  };

  // The label says what Play will play: "DJ, Mixed, any mood".
  const spoken = `DJ, ${MODES.find((m) => m.key === mode)?.label ?? 'Mixed'}, ${(MOODS.find((m) => m.key === mood)?.spoken ?? MOODS.find((m) => m.key === mood)?.label ?? 'Any mood').toLowerCase()}`;

  return (
    <View style={styles.djCard}>
      <Pressable
        onPress={start}
        disabled={loading}
        accessibilityRole="button"
        accessibilityLabel={spoken}
        accessibilityHint="Starts playing"
        accessibilityState={{ busy: loading }}
        style={({ pressed }) => [styles.djTop, { opacity: pressed ? 0.7 : 1 }]}
      >
        <DjPicture size={DJ_PICTURE} />
        <View style={{ flex: 1 }}>
          <Text style={type.heading} numberOfLines={1}>
            DJ
          </Text>
          <Text style={[type.label, { marginTop: space.xs }]} numberOfLines={1}>
            Nonstop music
          </Text>
        </View>
        {/* The visible cue, not its own target: the whole row is the button (hidden from screen readers). */}
        <View style={styles.djPlay} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          {loading ? <BackingSpinner color={colors.bg} /> : <Ionicons name="play" size={DJ_PLAY_GLYPH} color={colors.bg} style={playGlyphStyle(DJ_PLAY_GLYPH)} />}
        </View>
      </Pressable>
      {/* Their own accessible elements, outside the card's button (DESIGN.md §2 rows with buttons inside). */}
      <View accessibilityRole="radiogroup" accessibilityLabel="How familiar" style={[styles.djChips, { marginTop: space.md }]}>
        {MODES.map((m) => (
          <Chip key={m.key} label={m.label} radio active={mode === m.key} onPress={() => change({ mode: m.key })} />
        ))}
      </View>
      <View accessibilityRole="radiogroup" accessibilityLabel="Mood" style={[styles.djChips, { marginTop: space.sm }]}>
        {MOODS.map((m) => (
          <Chip key={m.key} label={m.label} accessibilityLabel={m.spoken} radio active={mood === m.key} onPress={() => change({ mood: m.key })} />
        ))}
      </View>
      {djPlaying && pending && <Text style={[type.label, { marginTop: space.sm }]}>Changes start with the DJ's next set.</Text>}
    </View>
  );
}

/** Sizes on the DJ card (DESIGN.md "The DJ card", "DJ picture"): the picture, the round Play and its glyph. */
const DJ_PICTURE = 56;
const DJ_PLAY = 44;
const DJ_PLAY_GLYPH = 22;

const styles = StyleSheet.create({
  djCard: { marginHorizontal: space.lg, padding: space.md, borderRadius: radius.md, backgroundColor: colors.surface },
  djTop: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  djPlay: { width: DJ_PLAY, height: DJ_PLAY, borderRadius: DJ_PLAY / 2, backgroundColor: colors.text, alignItems: 'center', justifyContent: 'center' },
  djChips: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm },
  grid: { flexDirection: 'row', flexWrap: 'wrap', borderRadius: radius.md, overflow: 'hidden' },
  title: { ...type.body, fontWeight: '600', marginTop: space.sm },
  subtitle: { ...type.small, color: colors.textDim, marginTop: space.xs },
});
