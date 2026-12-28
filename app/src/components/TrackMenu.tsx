// Long-press / "…" menu for a track. It opens as its own native sheet screen
// (app/src/app/track-menu.tsx) so iOS layers it correctly above the player,
// which is itself a modal. A React Native <Modal> opened from inside a native
// modal can end up hidden behind it and block every tap.
import { Ionicons } from './Icon';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { router } from 'expo-router';
import { useState } from 'react';
import { AccessibilityInfo, ActivityIndicator, Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { create } from 'zustand';
import { saveFavorite } from '../lib/favorites';
import { addToPlaylist, createPlaylist, music } from '../lib/jellyfin';
import { player, type Track } from '../lib/player';
import { EmptyMixError, startRadio } from '../lib/radio';
import { downloadFailedAlert, downloadsSupported, downloadTracks, removeDownloads, useCanDownload, useDownloads } from '../lib/downloads';
import { cancelSleepTimer, setSleepTimer, sleepLabel, SLEEP_CHOICES, useSleepTimer } from '../lib/sleepTimer';
import { colors, radius, space, type, touch } from '../lib/theme';
import { ActionSheet } from './ActionSheet';
import { Artwork, TextField, type IconName } from './ui';
import { ScreenToastHost } from './Toast';
import { dislikeSong, setArtistChoice, setSongLess, undislikeSong, useArtistChoice, useSongChoice } from '../lib/taste';
import { twuanflixConfigured } from '../lib/twuanflix';
import { reportSongProblem, useCanReportProblem } from '../lib/problemReport';

const useMenu = create<{ track: Track | null; fromPlayer: boolean; queueUid: string | null }>(() => ({
  track: null,
  fromPlayer: false,
  queueUid: null,
}));

/** `queueUid`: opened from a song in Up next, so the menu offers "Remove from queue" instead of "Add to queue". */
export function openTrackMenu(track: Track, opts: { fromPlayer?: boolean; queueUid?: string } = {}) {
  Haptics.selectionAsync();
  useMenu.setState({ track, fromPlayer: Boolean(opts.fromPlayer), queueUid: opts.queueUid ?? null });
  router.push('/track-menu');
}

/** The sheet's contents; rendered by the track-menu route. */
export function TrackMenuSheet() {
  const track = useMenu((s) => s.track);
  const fromPlayer = useMenu((s) => s.fromPlayer);
  const queueUid = useMenu((s) => s.queueUid);
  const [mode, setMode] = useState<'actions' | 'playlist' | 'sleep'>('actions');
  const sleep = useSleepTimer();
  const downloaded = useDownloads((st) => Boolean(track && st.songs[track.id]));
  const canDl = useCanDownload();
  // Actions that fetch first (radio) keep the sheet open with a spinner until they finish.
  const [busy, setBusy] = useState<string | null>(null);
  const insets = useSafeAreaInsets();
  const qc = useQueryClient();
  // Your music taste (DESIGN.md "Dislike shortcuts"), with a Twuanflix server only.
  const tasteOn = twuanflixConfigured();
  const songChoice = useSongChoice(tasteOn ? track?.id : undefined);
  const songDisliked = songChoice === 'dislike';
  const mainArtist = track ? { id: track.artistId, name: track.artist.split(', ')[0] } : undefined;
  const artistTaste = useArtistChoice(tasteOn && fromPlayer ? mainArtist : undefined);
  const canReport = useCanReportProblem();

  const dismiss = () => {
    if (router.canGoBack()) router.back();
  };
  // "Go to album/artist" from the player: close the sheet and the player, then open the page.
  const goTo = (path: string) => {
    router.back();
    if (fromPlayer && router.canGoBack()) router.back();
    router.push(path as never);
  };

  // `checked`: a choice that's set (Play less…): a trailing accent checkmark, and tapping it again undoes it.
  const actions: { icon: IconName; label: string; failTitle?: string; checked?: boolean; run: (t: Track) => void | Promise<void> }[] = [
    queueUid
      ? { icon: 'remove-circle', label: 'Remove from queue', run: () => player.remove(queueUid) }
      : { icon: 'list', label: 'Add to queue', run: (t) => player.addToQueue([t]) },
    {
      icon: 'radio',
      label: 'Start radio',
      failTitle: "Couldn't start radio",
      // The sheet closes first, then the player opens (or just closes, if we came from the player).
      run: async (t) => {
        await startRadio({ id: t.id, name: t.name }, { firstTrack: t, openPlayer: false });
      },
    },
    {
      icon: track?.isFavorite ? 'heart-dislike' : 'heart-outline',
      label: track?.isFavorite ? 'Remove from favorites' : 'Add to favorites',
      failTitle: "Couldn't update favorites",
      // Updates every screen right away; undone (with the error alert below) if Jellyfin refuses.
      run: (t) => saveFavorite(qc, t.id, !t.isFavorite),
    },
    { icon: 'add-circle-outline', label: 'Add to playlist…', run: () => setMode('playlist') },
    // Remove is always offered for a downloaded song; Download only when the account allows it.
    ...(downloadsSupported && track && (downloaded || canDl)
      ? [
          downloaded
            ? { icon: 'close-circle-outline' as IconName, label: 'Remove download', run: (t: Track) => removeDownloads([t.id]) }
            : {
                icon: 'arrow-down-circle-outline' as IconName,
                label: 'Download',
                // Runs in the background; the song row shows the downloaded mark when it's done.
                run: (t: Track) => {
                  downloadTracks([t], `song:${t.id}`).then((r) => {
                    if (r.failed) return downloadFailedAlert(r.failed);
                    if (!r.done) return;
                    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
                    AccessibilityInfo.announceForAccessibility(`Downloaded ${t.name}`);
                  });
                },
              },
        ]
      : []),
    ...(track?.albumId ? [{ icon: 'disc' as IconName, label: 'Go to album', run: (t: Track) => goTo(`/album/${t.albumId}`) }] : []),
    ...(track?.artistId ? [{ icon: 'person' as IconName, label: 'Go to artist', run: (t: Track) => goTo(`/artist/${t.artistId}`) }] : []),
    // "Play less of this song" and "Dislike song" everywhere songs are listed; Now Playing adds the same two
    // for the main artist. From Now Playing, playing from the DJ, a mix, radio or Shuffle all, a Dislike also
    // skips the song (Less never does). Once disliked, Less hides: Dislike already covers it.
    ...(tasteOn && !songDisliked
      ? [{ icon: 'trending-down-outline' as IconName, label: 'Play less of this song', checked: songChoice === 'less', run: (t: Track) => setSongLess(t, songChoice !== 'less') }]
      : []),
    ...(tasteOn
      ? [
          songDisliked
            ? { icon: 'thumbs-down' as IconName, label: 'Undo dislike song', run: (t: Track) => undislikeSong(t) }
            : { icon: 'thumbs-down-outline' as IconName, label: 'Dislike song', run: (t: Track) => void dislikeSong(t, { skip: fromPlayer }) },
        ]
      : []),
    ...(tasteOn && fromPlayer && mainArtist?.name && artistTaste.choice !== 'dislike'
      ? [
          {
            icon: 'trending-down-outline' as IconName,
            label: 'Play less of this artist',
            checked: artistTaste.choice === 'less',
            run: () =>
              setArtistChoice(mainArtist as { id?: string; name: string }, artistTaste.choice === 'less' ? 'normal' : 'less', artistTaste.choice),
          },
        ]
      : []),
    ...(tasteOn && fromPlayer && mainArtist?.name
      ? [
          artistTaste.choice === 'dislike'
            ? { icon: 'thumbs-down' as IconName, label: 'Undo dislike artist', run: () => setArtistChoice(mainArtist as { id?: string; name: string }, 'normal', 'dislike') }
            : {
                icon: 'thumbs-down-outline' as IconName,
                label: 'Dislike artist',
                run: () => setArtistChoice(mainArtist as { id?: string; name: string }, 'dislike', artistTaste.choice, { skip: true }),
              },
        ]
      : []),
    // Only from Now Playing: it's about what's playing, not this particular song.
    ...(fromPlayer
      ? [{ icon: 'moon-outline' as IconName, label: sleepLabel(sleep) ? `Sleep timer: ${sleepLabel(sleep)}` : 'Sleep timer', run: () => setMode('sleep') }]
      : []),
    // Last: rarely needed. The sheet closes, then the form opens (above Now Playing too).
    ...(canReport ? [{ icon: 'flag-outline' as IconName, label: 'Report a problem', run: (t: Track) => reportSongProblem(t) }] : []),
  ];

  if (!track) return null;
  return (
        <ActionSheet
          keyboardShouldPersistTaps="handled"
          resetKey={mode}
          overlay={<ScreenToastHost id="track-menu" bottom={insets.bottom} />}
          header={
            <>
              <Artwork uri={track.imageUrl} size={52} />
              <View style={{ flex: 1 }}>
                <Text style={styles.title} numberOfLines={1}>{track.name}</Text>
                <Text style={styles.subtitle} numberOfLines={1}>{[track.artist, track.album].filter(Boolean).join(' · ')}</Text>
              </View>
            </>
          }
        >
          {mode === 'actions' ? (
            actions.map((a) => (
              <Pressable
                key={a.label}
                style={({ pressed }) => [styles.action, pressed && { backgroundColor: colors.surfaceRaised }, busy !== null && busy !== a.label && { opacity: 0.4 }]}
                accessibilityRole="button"
                disabled={busy !== null}
                accessibilityState={{ busy: busy === a.label, disabled: busy !== null, ...(a.checked !== undefined ? { checked: a.checked } : {}) }}
                onPress={async () => {
                  const keepOpen = a.label.startsWith('Add to playlist') || a.label.startsWith('Sleep timer');
                  const waits = a.label === 'Start radio';
                  const navigates = a.label.startsWith('Go to');
                  if (!keepOpen && !waits && !navigates) dismiss();
                  if (waits) setBusy(a.label);
                  try {
                    await a.run(track);
                    if (waits) {
                      dismiss();
                      if (!fromPlayer) router.push('/player');
                    }
                  } catch (err) {
                    if (err instanceof EmptyMixError) Alert.alert('No radio for this yet', 'Try another song.');
                    else Alert.alert(a.failTitle ?? "Couldn't do that", 'Check your connection to Jellyfin and try again.');
                  } finally {
                    if (waits) setBusy(null);
                  }
                }}
              >
                {busy === a.label ? <ActivityIndicator color={colors.text} style={{ width: 22 }} /> : <Ionicons name={a.icon} size={22} color={colors.text} />}
                <Text style={[styles.actionText, a.checked !== undefined && { flex: 1 }]}>{a.label}</Text>
                {a.checked && <Ionicons name="checkmark" size={22} color={colors.accent} />}
              </Pressable>
            ))
          ) : mode === 'sleep' ? (
            <SleepPicker on={Boolean(sleepLabel(sleep))} onDone={dismiss} />
          ) : (
            <PlaylistPicker track={track} onDone={dismiss} />
          )}
        </ActionSheet>
  );
}

function SleepPicker({ on, onDone }: { on: boolean; onDone: () => void }) {
  const endOfSong = useSleepTimer((st) => Boolean(st.endOfSongUid));
  const choices = [
    ...SLEEP_CHOICES.map((c) => ({ label: c.label, selected: c.minutes === 0 && endOfSong, run: () => setSleepTimer(c.minutes) })),
    ...(on ? [{ label: 'Turn off', selected: false, run: cancelSleepTimer }] : []),
  ];
  return (
    <View>
      {choices.map((c) => (
        <Pressable
          key={c.label}
          style={({ pressed }) => [styles.action, pressed && { backgroundColor: colors.surfaceRaised }]}
          accessibilityRole="button"
          accessibilityState={{ selected: c.selected }}
          onPress={() => {
            c.run();
            onDone();
          }}
        >
          <Text style={[styles.actionText, { flex: 1 }]}>{c.label}</Text>
          {c.selected && <Ionicons name="checkmark" size={22} color={colors.accent} />}
        </Pressable>
      ))}
    </View>
  );
}

function PlaylistPicker({ track, onDone }: { track: Track; onDone: () => void }) {
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ['playlists'], queryFn: music.playlists });
  const [newName, setNewName] = useState('');

  const finish = () => {
    qc.invalidateQueries({ queryKey: ['playlists'] });
    onDone();
  };
  const withFeedback = async (run: () => Promise<unknown>) => {
    try {
      await run();
      finish();
    } catch {
      Alert.alert("Couldn't add to playlist", 'Check your connection to Jellyfin and try again.');
    }
  };

  return (
    <View>
      <View style={styles.newRow}>
        <TextField
          value={newName}
          onChangeText={setNewName}
          placeholder="New playlist name"
          accessibilityLabel="New playlist name"
          autoCapitalize="sentences"
          autoCorrect
          onSheet
          containerStyle={{ flex: 1 }}
        />
        <Pressable
          disabled={!newName.trim()}
          accessibilityRole="button"
          accessibilityLabel="Create playlist"
          accessibilityState={{ disabled: !newName.trim() }}
          hitSlop={8}
          onPress={() => withFeedback(() => createPlaylist(newName.trim(), [track.id]))}
          style={{ opacity: newName.trim() ? 1 : 0.4 }}
        >
          <Ionicons name="add-circle" size={32} color={colors.accent} />
        </Pressable>
      </View>
      {data?.Items.map((p) => (
        <Pressable
          key={p.Id}
          style={({ pressed }) => [styles.action, pressed && { backgroundColor: colors.surfaceRaised }]}
          accessibilityRole="button"
          accessibilityLabel={`Add to ${p.Name}`}
          onPress={() => withFeedback(() => addToPlaylist(p.Id, [track.id]))}
        >
          <Text style={styles.actionText}>{p.Name}</Text>
        </Pressable>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  title: { ...type.body, fontWeight: '700' },
  subtitle: { ...type.label, marginTop: space.xs },
  action: { flexDirection: 'row', alignItems: 'center', gap: space.lg, paddingHorizontal: space.lg, minHeight: touch.row },
  actionText: { ...type.body },
  newRow: { flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingHorizontal: space.lg, paddingVertical: space.sm },
});
