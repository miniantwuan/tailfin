// The DJ (silent): plays a set from the Twuanflix server (a few songs each from a chain of related
// artists you like) and quietly tops the queue up with the next set before it runs out.
import { router } from 'expo-router';
import { AccessibilityInfo, Alert } from 'react-native';
import { create } from 'zustand';
import { player, toTrack, usePlayer } from './player';
import { twuanflix, type DjSet } from './twuanflix';

export const DJ_SOURCE = 'DJ';
const TOP_UP_WHEN_LEFT = 4;

let lastArtistId: string | undefined;
// Why each DJ song was picked ("Like Radiohead"), by song id, for Now Playing.
const reasons = new Map<string, string>();

/** Why the DJ picked this song, if it did. */
export const djReason = (trackId: string) => reasons.get(trackId);

/**
 * What the DJ card and Up next say about the DJ (DESIGN.md "The DJ card", "Everything left out"):
 * `pendingChange` while a Familiar/Mixed/Discover or mood change waits for the next set; `nothingLeft`
 * when a top-up found nothing left to play because of Dislikes.
 */
export const useDj = create<{ pendingChange: boolean; nothingLeft: boolean }>(() => ({ pendingChange: false, nothingLeft: false }));

/** A DJ card choice changed: while the DJ plays, say it starts with the next set. */
export function noteDjSettingsChanged() {
  if (usePlayer.getState().source !== DJ_SOURCE) return;
  if (!useDj.getState().pendingChange) AccessibilityInfo.announceForAccessibility("Changes start with the DJ's next set.");
  useDj.setState({ pendingChange: true });
}

function noteReasons(set: DjSet) {
  const byArtist = new Map(set.segments.map((s) => [s.artist.trim().toLowerCase(), s.reason]));
  for (const t of set.tracks) {
    // A song's own reason (the mood note) comes before its artist's.
    const reason = set.trackReasons?.[t.Id] ?? byArtist.get((t.Artists?.[0] ?? t.ArtistItems?.[0]?.Name ?? '').trim().toLowerCase());
    if (reason) reasons.set(t.Id, reason);
  }
  if (reasons.size > 500) [...reasons.keys()].slice(0, reasons.size - 500).forEach((k) => reasons.delete(k));
}

/** Resume listening: the artist the next set carries on from (saved with the queue, put back on restore). */
export const djAfter = () => lastArtistId;

/** Resume listening: a restored DJ queue carries on from `after`, with each song's reason back. */
export function restoreDj(after: string | undefined, why: Iterable<readonly [string, string]>) {
  lastArtistId = after;
  nextSetFirstUid = null;
  for (const [id, reason] of why) reasons.set(id, reason);
  useDj.setState({ pendingChange: false, nothingLeft: false });
}

let fetching = false;
// After a failed or empty top-up, wait before trying again (this check runs on every player update).
let retryAfter = 0;
const RETRY_MS = 60_000;

export class EmptyDjError extends Error {}

/** DESIGN.md "Everything left out": the Alert when the DJ has nothing left to play because of Dislikes. */
export function nothingLeftAlert() {
  Alert.alert('Nothing left to play', 'Change your music taste to bring some back.', [
    { text: 'Not now', style: 'cancel' },
    { text: 'Open music taste', onPress: () => router.push('/music-taste') },
  ]);
}
/** Everything is left out by the person's Dislikes (DESIGN.md "Everything left out"). */
export class NothingLeftError extends Error {}

/**
 * Starts the DJ and opens Now Playing (unless `open` is false). Throws EmptyDjError when there's no
 * listening history yet, NothingLeftError when Dislikes leave nothing to play.
 */
export async function startDj(opts: { open?: boolean } = {}) {
  const generation = player.playGeneration();
  const set = await twuanflix.dj();
  // Something else started while the set loaded: that wins.
  if (generation !== player.playGeneration()) return false;
  if (set.nothingLeft) throw new NothingLeftError();
  if (!set.tracks.length) throw new EmptyDjError();
  lastArtistId = set.lastArtistId;
  noteReasons(set);
  useDj.setState({ pendingChange: false, nothingLeft: false });
  nextSetFirstUid = null;
  player.play(set.tracks.map(toTrack), 0, { source: DJ_SOURCE });
  if (opts.open !== false) router.push('/player');
  return true;
}

/** Ends the DJ: the current song finishes and nothing more is added (Clear in Up next). */
export function endDj() {
  if (usePlayer.getState().source === DJ_SOURCE) usePlayer.setState({ source: null });
}

/** The queue slot of the newest set's first song: "Changes start with the DJ's next set." clears when it's playing. */
let nextSetFirstUid: string | null = null;

// While the DJ is playing, fetch the next set when only a few songs are left.
usePlayer.subscribe((state) => {
  if (nextSetFirstUid && state.queue[state.index]?.uid === nextSetFirstUid) {
    nextSetFirstUid = null;
    useDj.setState({ pendingChange: false });
  }
  // A queue restored from last time isn't topped up until the person plays it (player.ts `dormant`).
  if (state.source !== DJ_SOURCE || fetching || !state.queue.length || Date.now() < retryAfter || player.dormant()) return;
  if (state.queue.length - state.index - 1 > TOP_UP_WHEN_LEFT) return;
  fetching = true;
  const queueAtStart = state.queue[0]?.uid;
  twuanflix
    .dj(lastArtistId)
    .then((set) => {
      const now = usePlayer.getState();
      // Only if the same DJ session is still playing.
      if (now.source !== DJ_SOURCE || now.queue[0]?.uid !== queueAtStart) return;
      if (!set.tracks.length) {
        // Dislikes left nothing: the current song finishes and Up next says why.
        if (set.nothingLeft) useDj.setState({ nothingLeft: true });
        retryAfter = Date.now() + RETRY_MS;
        return;
      }
      lastArtistId = set.lastArtistId ?? lastArtistId;
      noteReasons(set);
      useDj.setState({ nothingLeft: false });
      const before = usePlayer.getState().queue.length;
      player.appendToEnd(set.tracks.map(toTrack));
      // Changes made on the DJ card apply once this set's first song is playing (the subscription below).
      nextSetFirstUid = usePlayer.getState().queue[before]?.uid ?? null;
    })
    .catch(() => {
      // Offline or server down: try again in a minute; the set just ends if it never comes back.
      retryAfter = Date.now() + RETRY_MS;
    })
    .finally(() => {
      fetching = false;
    });
});
