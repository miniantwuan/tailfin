// "Your music taste" (DESIGN.md "Your music taste and the DJ"): what Twuanflix thinks this person likes,
// and their corrections. `?first=1` is the first DJ tap's variant: a line at the top and a pinned
// "Start the DJ" footer (no mini player).
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '../components/Icon';
import { ME_TASTE_KEY } from '../components/MixCard';
import { ArtistRow, GenreRow } from '../components/TasteRows';
import { Button, Loading, Message, SectionHeader, TextButton } from '../components/ui';
import { EmptyDjError, nothingLeftAlert, NothingLeftError, startDj } from '../lib/dj';
import { GONE, noteTasteChanged, saveChoice, saveFailed, toastSubject, TASTE_KEY, useTasteLocal } from '../lib/taste';
import { colors, readableColumn, space, touch, type } from '../lib/theme';
import { hideToast, showToast, useToastAnchor } from '../lib/toast';
import { twuanflix, type LeftOut, type Me, type TasteArtist, type TasteChoice, type TastePage } from '../lib/twuanflix';

export { ErrorBoundary } from '../components/ScreenError';

const fmt = (n: number) => n.toLocaleString('en-US');
const plural = (n: number, one: string, many: string) => `${fmt(n)} ${n === 1 ? one : many}`;

/** "Mostly Metal, Rock and Hip-Hop." / "Mostly Metal and Rock." / "Mostly Metal." */
function mainSound(names: string[]) {
  if (!names.length) return null;
  if (names.length === 1) return `Mostly ${names[0]}.`;
  return `Mostly ${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}.`;
}

export default function MusicTaste() {
  const { first } = useLocalSearchParams<{ first?: string }>();
  const firstTap = first === '1';
  const qc = useQueryClient();
  const q = useQuery({ queryKey: TASTE_KEY, queryFn: twuanflix.taste });
  const [othersOpen, setOthersOpen] = useState(false);
  const [starting, setStarting] = useState(false);
  const [footer, setFooter] = useState(0);
  // Something changed here: the person's mixes are rebuilt when they leave (DESIGN.md "Your music taste").
  const changed = useRef(false);
  const seenSent = useRef(false);
  useToastAnchor(firstTap && footer ? footer : null);

  useEffect(
    () => () => {
      if (changed.current) void qc.invalidateQueries({ queryKey: ['mixes'] });
    },
    [qc],
  );
  // It counts as seen once it has loaded, changes or not (the first DJ tap then plays straight away).
  useEffect(() => {
    if (!q.data || q.data.seen || seenSent.current) return;
    seenSent.current = true;
    twuanflix
      .tasteSeen()
      .then(() => qc.setQueryData<Me>(ME_TASTE_KEY, (me) => (me ? { ...me, tasteSeen: true } : me)))
      .catch(() => {
        seenSent.current = false;
      });
  }, [q.data, qc]);

  const patchPage = (fn: (p: TastePage) => TastePage) => qc.setQueryData<TastePage>(TASTE_KEY, (p) => (p ? fn(p) : p));

  /** A family's choice: the chip moves at once; Left out follows; Dislike shows the Toast. */
  const setFamily = async (key: string, name: string, value: TasteChoice, before: TasteChoice) => {
    const apply = (v: TasteChoice) =>
      patchPage((p) => ({
        ...p,
        genres: p.genres.map((g) => (g.key === key ? { ...g, choice: v } : g)),
        otherGenres: p.otherGenres.map((g) => (g.key === key ? { ...g, choice: v } : g)),
        leftOut: withLeftOut(p.leftOut, { kind: 'family', key, name }, v),
      }));
    apply(value);
    try {
      await saveChoice({ kind: 'family', key, value });
      changed.current = true;
      if (value === 'dislike')
        showToast(GONE.family, {
          name,
          run: async () => {
            apply(before);
            try {
              await saveChoice({ kind: 'family', key, value: before });
            } catch (err) {
              apply('dislike');
              saveFailed();
              throw err;
            }
          },
        }, toastSubject({ kind: 'family', key }));
    } catch {
      apply(before);
      saveFailed();
    }
  };

  const setArtist = async (a: TasteArtist, value: TasteChoice, before: TasteChoice) => {
    const leftOutPatch = (v: TasteChoice) => patchPage((p) => ({ ...p, leftOut: withLeftOut(p.leftOut, { kind: 'artist', key: a.nameKey, name: a.name, id: a.id }, v) }));
    leftOutPatch(value);
    try {
      await saveChoice({ kind: 'artist', id: a.id, name: a.name, value }, before);
      changed.current = true;
      if (value === 'dislike')
        showToast(GONE.artist, {
          name: a.name,
          run: async () => {
            leftOutPatch(before);
            try {
              await saveChoice({ kind: 'artist', id: a.id, name: a.name, value: before }, 'dislike');
            } catch (err) {
              leftOutPatch('dislike');
              saveFailed();
              throw err;
            }
          },
        }, toastSubject({ kind: 'artist', name: a.name }));
    } catch {
      leftOutPatch(before);
      saveFailed();
    }
  };

  /** Undo in Left out: back to Normal, the row goes, "Metal is back". */
  const undoLeftOut = async (item: LeftOut) => {
    const drop = () => patchPage((p) => ({ ...p, leftOut: p.leftOut.filter((l) => !(l.kind === item.kind && l.key === item.key)) }));
    const snapshot = qc.getQueryData<TastePage>(TASTE_KEY);
    drop();
    if (item.kind === 'family') patchPage((p) => ({ ...p, genres: p.genres.map((g) => (g.key === item.key ? { ...g, choice: 'normal' } : g)), otherGenres: p.otherGenres.map((g) => (g.key === item.key ? { ...g, choice: 'normal' } : g)) }));
    try {
      if (item.kind === 'family') await saveChoice({ kind: 'family', key: item.key, value: 'normal' });
      else if (item.kind === 'artist') await saveChoice({ kind: 'artist', id: item.id, name: item.name, value: 'normal' }, 'dislike');
      else await saveChoice({ kind: 'song', id: item.id ?? item.key, value: 'normal' }, 'dislike');
      changed.current = true;
      AccessibilityInfo.announceForAccessibility(`${item.name} is back`);
    } catch {
      if (snapshot) qc.setQueryData(TASTE_KEY, snapshot);
      saveFailed();
    }
  };

  const startOver = () =>
    Alert.alert('Start over?', 'This clears every More, Less and Dislike you\'ve set. The DJ and your mixes go back to learning from your plays and favorites.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Start over',
        style: 'destructive',
        onPress: async () => {
          try {
            await twuanflix.startOver();
            changed.current = true;
            noteTasteChanged();
            hideToast();
            useTasteLocal.setState({ songs: {}, artists: {} });
            patchPage((p) => ({
              ...p,
              genres: p.genres.map((g) => ({ ...g, choice: 'normal' })),
              otherGenres: p.otherGenres.map((g) => ({ ...g, choice: 'normal' })),
              artists: p.artists.map((a) => ({ ...a, choice: 'normal' })),
              leftOut: [],
            }));
            void qc.invalidateQueries({ queryKey: ['taste'] });
            AccessibilityInfo.announceForAccessibility('Cleared');
          } catch {
            saveFailed();
          }
        },
      },
    ]);

  /** First DJ tap: the set loads (button loading), then this page closes and Now Playing opens. */
  const startTheDj = async () => {
    setStarting(true);
    try {
      if (await startDj({ open: false })) {
        router.back();
        router.push('/player');
      }
    } catch (err) {
      if (err instanceof NothingLeftError) nothingLeftAlert();
      else if (err instanceof EmptyDjError) Alert.alert('Nothing to play yet', 'Play some music first, and the DJ will learn what you like.');
      else Alert.alert("Couldn't start the DJ", 'Check your connection and try again.');
    } finally {
      setStarting(false);
    }
  };

  const body = q.isLoading ? (
    <Loading />
  ) : !q.data ? (
    <Message
      title="Couldn't load your music taste"
      detail="Check your connection and try again."
      action={<Button title="Try again" variant="secondary" loading={q.isRefetching} onPress={() => q.refetch()} />}
    />
  ) : (
    <Content
      page={q.data}
      firstTap={firstTap}
      othersOpen={othersOpen}
      setOthersOpen={setOthersOpen}
      setFamily={setFamily}
      setArtist={setArtist}
      undoLeftOut={undoLeftOut}
      startOver={startOver}
    />
  );

  if (!firstTap) return <View style={{ flex: 1, backgroundColor: colors.bg }}>{body}</View>;
  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <View style={{ flex: 1 }}>{body}</View>
      {/* Pinned footer, inside the safe area; the page scrolls above it (no mini player on this variant). */}
      <SafeAreaView edges={['bottom']} style={styles.footer} onLayout={(e) => setFooter(e.nativeEvent.layout.height)}>
        <Button title="Start the DJ" accessibilityHint="Starts playing" loading={starting} onPress={startTheDj} />
      </SafeAreaView>
    </View>
  );
}

/** Left out as it should read after a change: a Dislike joins it (most recent first); anything else leaves it. */
function withLeftOut(list: LeftOut[], item: Omit<LeftOut, 'changedAt'>, value: TasteChoice): LeftOut[] {
  const rest = list.filter((l) => !(l.kind === item.kind && l.key === item.key));
  return value === 'dislike' ? [{ ...item, changedAt: new Date().toISOString() }, ...rest] : rest;
}

function Content({
  page,
  firstTap,
  othersOpen,
  setOthersOpen,
  setFamily,
  setArtist,
  undoLeftOut,
  startOver,
}: {
  page: TastePage;
  firstTap: boolean;
  othersOpen: boolean;
  setOthersOpen: (v: boolean) => void;
  setFamily: (key: string, name: string, v: TasteChoice, before: TasteChoice) => void;
  setArtist: (a: TasteArtist, v: TasteChoice, before: TasteChoice) => void;
  undoLeftOut: (l: LeftOut) => void;
  startOver: () => void;
}) {
  const local = useTasteLocal((s) => s.artists);
  const { summary } = page;
  const hasPlays = summary.hasPlays && page.genres.length > 0;
  const dislikedFamilies = new Set([...page.genres, ...page.otherGenres].filter((g) => g.choice === 'dislike').map((g) => g.key));
  const anySet =
    page.leftOut.length > 0 ||
    [...page.genres, ...page.otherGenres, ...page.artists].some((x) => x.choice !== 'normal') ||
    Object.values(local).some((v) => v !== 'normal');
  const built = [summary.plays ? plural(summary.plays, 'play', 'plays') : null, summary.favorites ? plural(summary.favorites, 'favorite', 'favorites') : null]
    .filter(Boolean)
    .join(' and ');
  const sound = mainSound(summary.mainFamilies);

  return (
    <ScrollView contentContainerStyle={[{ paddingBottom: space.xxl }, readableColumn]}>
      <View style={styles.summary}>
        {firstTap && <Text style={[type.body, { marginBottom: space.md }]}>Tell the DJ what you like. You can change this any time from the menu.</Text>}
        {hasPlays ? (
          <>
            {built ? <Text style={type.label}>{`Built from ${built}`}</Text> : null}
            {sound ? <Text style={[type.body, { marginTop: space.xs }]}>{sound}</Text> : null}
            <Text style={[type.label, { marginTop: space.sm }]}>Changes reach the DJ from its next set, and your mixes when you leave this page.</Text>
          </>
        ) : (
          <Text style={type.body}>Play some music and this fills in.</Text>
        )}
      </View>

      <SectionHeader title="Your genres" />
      <View style={styles.rows}>
        {hasPlays
          ? page.genres.map((g) => <GenreRow key={g.key} name={g.name} share={g.share} value={g.choice} onChange={(v) => setFamily(g.key, g.name, v, g.choice)} />)
          : page.otherGenres.map((g) => <GenreRow key={g.key} name={g.name} value={g.choice} onChange={(v) => setFamily(g.key, g.name, v, g.choice)} />)}
      </View>
      {hasPlays && page.otherGenres.length > 0 && (
        <>
          <Pressable
            onPress={() => setOthersOpen(!othersOpen)}
            accessibilityRole="button"
            accessibilityLabel={`Others in your library, ${plural(page.otherGenres.length, 'genre', 'genres')}`}
            accessibilityState={{ expanded: othersOpen }}
            style={({ pressed }) => [styles.others, pressed && { backgroundColor: colors.surface }]}
          >
            <View style={{ flex: 1 }}>
              <Text style={type.rowTitle}>Others in your library</Text>
              <Text style={type.label}>{plural(page.otherGenres.length, 'genre', 'genres')}</Text>
            </View>
            <Ionicons name={othersOpen ? 'chevron-up' : 'chevron-down'} size={20} color={colors.textDim} />
          </Pressable>
          {othersOpen && (
            <View style={[styles.rows, { marginTop: space.md }]}>
              {page.otherGenres.map((g) => (
                <GenreRow key={g.key} name={g.name} value={g.choice} onChange={(v) => setFamily(g.key, g.name, v, g.choice)} />
              ))}
            </View>
          )}
        </>
      )}

      <SectionHeader title="Your artists" />
      {hasPlays && (
        <View style={styles.rows}>
          {page.artists.map((a) => (
            <ArtistRow key={a.id} artist={a} familyLeftOut={Boolean(a.family && dislikedFamilies.has(a.family.key))} onChange={(v, before) => setArtist(a, v, before)} />
          ))}
        </View>
      )}
      <View style={styles.showAll}>
        <Button title="Show all artists" variant="secondary" onPress={() => router.push('/taste-artists')} />
      </View>

      {page.leftOut.length > 0 && (
        <>
          <SectionHeader title="Left out" />
          {page.leftOut.map((l) => (
            <View key={`${l.kind}:${l.key}`} style={styles.leftOut}>
              <View style={{ flex: 1 }}>
                <Text style={type.rowTitle} numberOfLines={1}>
                  {l.name}
                </Text>
                <Text style={type.label} numberOfLines={1}>
                  {l.kind === 'family' ? 'Genre' : l.kind === 'artist' ? 'Artist' : ['Song', l.artistName].filter(Boolean).join(' · ')}
                </Text>
              </View>
              <TextButton title="Undo" accessibilityLabel={`Undo, bring back ${l.name}`} onPress={() => undoLeftOut(l)} />
            </View>
          ))}
        </>
      )}

      {anySet && (
        <View style={styles.startOver}>
          <TextButton title="Start over" danger onPress={startOver} />
        </View>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  summary: { paddingHorizontal: space.lg, paddingTop: space.lg },
  rows: { gap: space.lg },
  others: { flexDirection: 'row', alignItems: 'center', minHeight: touch.row, paddingHorizontal: space.lg, marginTop: space.lg },
  showAll: { paddingHorizontal: space.lg, marginTop: space.lg, alignItems: 'flex-start' },
  leftOut: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.lg, minHeight: touch.row },
  startOver: { paddingHorizontal: space.lg, marginTop: space.xl, alignItems: 'flex-start' },
  footer: { backgroundColor: colors.bg, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border, paddingHorizontal: space.lg, paddingVertical: space.md },
});
