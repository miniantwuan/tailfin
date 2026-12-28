import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { useState } from 'react';
import { router, useLocalSearchParams } from 'expo-router';
import { AccessibilityInfo, Alert, FlatList, StyleSheet, Text, View } from 'react-native';
import { MixArtwork } from '../../components/MixCard';
import { TrackRow } from '../../components/TrackRow';
import { Button, formatDuration, LabeledIcon, Loading, Message } from '../../components/ui';
import { createPlaylist, music } from '../../lib/jellyfin';
import { player, toTrack } from '../../lib/player';
import { shufflePlay, useShuffling } from '../../lib/shufflePlay';
import { readableColumn, space, type } from '../../lib/theme';
import { twuanflix } from '../../lib/twuanflix';
import { normId, useTasteLocal } from '../../lib/taste';

/** One daily mix or Discover. Uses the same data as Home's "Made for you" row. */
export default function MixScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const shuffling = useShuffling((st) => st.key === `mix:${id}`);
  const mixes = useQuery({ queryKey: ['mixes'], queryFn: twuanflix.mixes, staleTime: 30 * 60_000 });
  const qc = useQueryClient();
  const [saving, setSaving] = useState(false);
  /** The playlist's id once saved; the button then becomes "Open playlist". */
  const [savedId, setSavedId] = useState<string | null>(null);
  // Same key as Library's playlists, so an already-saved mix is recognised when you come back.
  const playlists = useQuery({ queryKey: ['playlists'], queryFn: music.playlists });
  // A song disliked here drops out of the list at once; Undo puts it back (DESIGN.md "Dislike shortcuts").
  const localSongs = useTasteLocal((st) => st.songs);

  if (mixes.isLoading) return <Loading />;
  // A failed refetch keeps showing the mix that already loaded.
  if (mixes.isError && !mixes.data) {
    return (
      <Message
        title="Couldn't load this mix"
        detail="Check your connection and try again."
        action={<Button title="Try again" variant="secondary" loading={mixes.isRefetching} onPress={() => mixes.refetch()} />}
      />
    );
  }
  const mix = mixes.data?.mixes.find((m) => m.id === id);
  if (!mix) {
    return <Message title="This mix isn't available" detail="Mixes change every day. Pick one from Home." />;
  }
  const tracks = mix.tracks.filter((t) => localSongs[normId(t.Id)] !== 'dislike').map(toTrack);
  const total = tracks.reduce((s, t) => s + t.duration, 0);
  const source = mix.title;
  const playlistName = `${mix.title} · ${new Date(`${mixes.data!.day}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
  const existingId = savedId ?? playlists.data?.Items.find((p) => p.Name === playlistName)?.Id ?? null;

  // Mixes change every day; saving keeps today's songs as a normal Jellyfin playlist.
  const save = async () => {
    setSaving(true);
    try {
      const created = await createPlaylist(playlistName, mix.tracks.map((t) => t.Id));
      setSavedId(created.Id);
      qc.invalidateQueries({ queryKey: ['playlists'] });
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
      AccessibilityInfo.announceForAccessibility('Saved to your playlists');
    } catch {
      Alert.alert("Couldn't save the playlist", 'Check your connection and try again.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <FlatList
      // Wide screens: the header and songs keep to the readable column (DESIGN.md §3).
      contentContainerStyle={readableColumn}
      data={tracks}
      keyExtractor={(t, i) => `${t.id}-${i}`}
      ListHeaderComponent={
        <View style={styles.header}>
          <MixArtwork tracks={mix.tracks} size={200} />
          <Text style={[type.title, styles.title]}>{mix.title}</Text>
          <Text style={[type.label, styles.center]}>{mix.subtitle}</Text>
          <Text style={type.label}>{`${tracks.length} ${tracks.length === 1 ? 'song' : 'songs'} · ${formatDuration(total)}`}</Text>
          <View style={styles.actions}>
            <Button title="Play" icon="play" disabled={!tracks.length || shuffling} onPress={() => player.play(tracks, 0, { source })} style={{ flex: 1 }} />
            <Button
              title="Shuffle"
              icon="shuffle"
              variant="secondary"
              loading={shuffling}
              disabled={!tracks.length}
              onPress={() => shufflePlay(tracks, source, `mix:${id}`)}
              style={{ flex: 1 }}
            />
          </View>
          <View style={styles.secondary}>
            {existingId ? (
              <LabeledIcon icon="musical-notes-outline" label="Open playlist" onPress={() => router.push(`/playlist/${existingId}`)} />
            ) : (
              // Wait for the playlist list, so an already-saved mix can't be saved twice.
              <LabeledIcon icon="bookmark-outline" label="Save" loading={saving || playlists.isLoading} disabled={!tracks.length || playlists.isError} onPress={save} />
            )}
            <LabeledIcon icon="list" label="Add to queue" disabled={!tracks.length} onPress={() => player.addToQueue(tracks)} />
          </View>
        </View>
      }
      ListEmptyComponent={<Message title="This mix is empty" detail="Play some music and check back tomorrow." />}
      renderItem={({ item, index }) => <TrackRow track={item} onPress={() => player.play(tracks, index, { source })} />}
      ListFooterComponent={<View style={{ height: space.xxl }} />}
    />
  );
}

const styles = StyleSheet.create({
  header: { alignItems: 'center', padding: space.lg },
  title: { marginTop: space.lg, textAlign: 'center' },
  center: { textAlign: 'center', marginTop: space.xs },
  actions: { flexDirection: 'row', gap: space.md, marginTop: space.lg, alignSelf: 'stretch' },
  secondary: { flexDirection: 'row', justifyContent: 'center', alignSelf: 'stretch', gap: space.sm, marginTop: space.lg },
});

// If this screen crashes, show a fallback here instead of losing the whole app.
export { ErrorBoundary } from '../../components/ScreenError';
