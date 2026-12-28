// "Shuffle" buttons: ask the Twuanflix server for an order where each song sounds like the one before
// (from the sound analysis), and fall back to the phone's own shuffle if it's unavailable or slow.
import { create } from 'zustand';
import { player, usePlayer, type QueueEntry, type Track } from './player';
import { playedRecently, recentlyPlayed } from './recentPlays';
import { twuanflix, twuanflixConfigured } from './twuanflix';

const WAIT_MS = 1500;
const MAX_TRACKS = 2000;

/**
 * Which Shuffle is waiting for the server's order (its screen shows the Button loading state), by a key
 * the screen picks (e.g. the album id). A newer Shuffle tap anywhere takes over; the older one is dropped.
 */
export const useShuffling = create<{ key: string | null }>(() => ({ key: null }));
let seq = 0;

/** `first`: position of a song to start with (it's kept first unless heard in the last 12 hours). */
export async function shufflePlay(tracks: Track[], source?: string, key = source ?? 'shuffle', first?: number) {
  if (!tracks.length) return;
  const mine = ++seq;
  useShuffling.setState({ key });
  try {
    const generation = player.playGeneration();
    const order = await smoothOrder(tracks, first);
    // A newer Shuffle, or something else started while we waited: that wins.
    if (mine !== seq || generation !== player.playGeneration()) return;
    // Without the server's order, the phone's shuffle starts with `first` itself.
    player.play(tracks, order ? 0 : (first ?? 0), { shuffle: true, source, order: order ?? undefined });
  } finally {
    if (mine === seq) useShuffling.setState({ key: null });
  }
}

async function smoothOrder(tracks: Track[], first?: number): Promise<number[] | null> {
  if (!twuanflixConfigured() || tracks.length < 3 || tracks.length > MAX_TRACKS) return null;
  const recent = recentlyPlayed();
  const heard = tracks.filter((t) => playedRecently(recent, t.id)).map((t) => t.id);
  try {
    const res = await Promise.race([
      twuanflix.soundOrder(
        tracks.map((t) => ({ id: t.id, title: t.name, album: t.album, albumArtist: t.albumArtist, artist: t.artist })),
        heard,
        first !== undefined ? tracks[first]?.id : undefined,
      ),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), WAIT_MS)),
    ]);
    if (!res?.order || res.order.length !== tracks.length) return null;
    // Ids back to positions (the same song can appear twice in a playlist).
    const positions = new Map<string, number[]>();
    tracks.forEach((t, i) => positions.set(t.id, [...(positions.get(t.id) ?? []), i]));
    const order = res.order.map((id) => positions.get(id)?.shift());
    return order.every((i): i is number => i !== undefined) ? order : null;
  } catch {
    return null; // server down or older server: the phone's own shuffle
  }
}

// The shuffle toggle (Now Playing, Up next, lock screen) shuffles on the phone at once; then, if the
// server has a smoother order, the waiting songs are quietly re-ordered, unless anything changed meanwhile.
player.setShuffleRefiner((upcoming: QueueEntry[]) => {
  const before = usePlayer.getState().queue.map((e) => e.uid).join();
  smoothOrder(upcoming)
    .then((order) => {
      if (!order || usePlayer.getState().queue.map((e) => e.uid).join() !== before) return;
      player.reorderUpcoming(order.map((i) => upcoming[i].uid));
    })
    .catch(() => undefined);
});
