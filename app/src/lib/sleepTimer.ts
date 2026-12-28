// Sleep timer: pause after a number of minutes, or when the current song ends.
// Checked on every player update (about twice a second while playing), which keeps running while the
// app plays in the background, plus a 5-second check for when playback is paused.
import * as Haptics from 'expo-haptics';
import { AccessibilityInfo } from 'react-native';
import { create } from 'zustand';
import { player, usePlayer } from './player';

interface SleepState {
  /** When to pause (ms since epoch), for a minutes timer. */
  endsAt: number | null;
  /** Pause when this queue slot finishes, for "End of this song". */
  endOfSongUid: string | null;
}

export const useSleepTimer = create<SleepState>(() => ({ endsAt: null, endOfSongUid: null }));

export const SLEEP_CHOICES = [
  { label: 'End of this song', minutes: 0 },
  { label: '15 minutes', minutes: 15 },
  { label: '30 minutes', minutes: 30 },
  { label: '45 minutes', minutes: 45 },
  { label: '1 hour', minutes: 60 },
];

export function setSleepTimer(minutes: number) {
  const { queue, index } = usePlayer.getState();
  if (minutes === 0) useSleepTimer.setState({ endsAt: null, endOfSongUid: queue[index]?.uid ?? null });
  else useSleepTimer.setState({ endsAt: Date.now() + minutes * 60_000, endOfSongUid: null });
  Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
  AccessibilityInfo.announceForAccessibility(minutes === 0 ? 'Sleep timer set for the end of this song' : `Sleep timer set for ${minutes} minutes`);
}

export function cancelSleepTimer() {
  useSleepTimer.setState({ endsAt: null, endOfSongUid: null });
  AccessibilityInfo.announceForAccessibility('Sleep timer off');
}

/** "23 min left", "end of this song", or null when off. */
export function sleepLabel(s: SleepState, now = Date.now()): string | null {
  if (s.endOfSongUid) return 'end of this song';
  if (s.endsAt) return `${Math.max(1, Math.ceil((s.endsAt - now) / 60_000))} min left`;
  return null;
}

function fire() {
  useSleepTimer.setState({ endsAt: null, endOfSongUid: null });
  player.pause();
}

function check() {
  const { endsAt, endOfSongUid } = useSleepTimer.getState();
  if (!endsAt && !endOfSongUid) return;
  if (endsAt && Date.now() >= endsAt) return fire();
  if (endOfSongUid) {
    const { queue, index, position, duration } = usePlayer.getState();
    const current = queue[index];
    // Pause just before the end, so the next song doesn't start (gapless playback moves on by itself);
    // if the song changed anyway (skipped or the check came late), pause right away.
    if (!current || current.uid !== endOfSongUid || (duration > 0 && duration - position < 0.8)) fire();
  }
}

usePlayer.subscribe(check);
setInterval(check, 5000);

/** Short form for Now Playing: "23 min" or "End of song". */
export function sleepShort(s: SleepState, now = Date.now()): string | null {
  if (s.endOfSongUid) return 'End of song';
  if (s.endsAt) return `${Math.max(1, Math.ceil((s.endsAt - now) / 60_000))} min`;
  return null;
}
