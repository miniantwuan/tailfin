// Playback engine.
//
// The queue lives here (in JS) and is mirrored 1:1 into expo-audio's native
// playlist, which handles gapless transitions, background playback and the
// lock-screen / Control Center / Bluetooth controls. Every queue change is
// applied to both, index for index.
//
// While the music is cast (musicCast.ts), the native playlist stays mirrored but
// paused and off the lock screen; the controls below drive the TV instead, and
// the TV's song, position and play state are written back into usePlayer.
import * as Haptics from 'expo-haptics';
import { AccessibilityInfo, Alert, AppState, Platform } from 'react-native';
import { createAudioPlaylist, setAudioModeAsync, type AudioPlaylist, type AudioPlaylistStatus } from 'expo-audio';
import { create } from 'zustand';
import { imageUrl, reportPlayback, streamUrl, ticksToSeconds, type Item } from './jellyfin';
import { loadRecentPlays, notePlayed, playedRecently, recentlyPlayed } from './recentPlays';
import { freshShuffle } from './shuffle';
import { localUri } from './downloads';
import { SongPlay } from './playCount';
import { randomId } from './storage';
import { PlayFailures } from './playFailures';
import { isQueueEnd } from './radioRules';
import { showToast } from './toast';

export interface Track {
  id: string;
  name: string;
  artist: string;
  artistId?: string;
  album?: string;
  albumId?: string;
  /** Used to match the song to its sound analysis on the Twuanflix server. */
  albumArtist?: string;
  /** Jellyfin has lyrics for this song (10.9+). */
  hasLyrics?: boolean;
  /** Disc and track number, so downloaded albums list and play in album order. */
  disc?: number;
  trackNumber?: number;
  duration: number; // seconds
  imageUrl?: string;
  isFavorite?: boolean;
}

export interface QueueEntry extends Track {
  /** Unique per queue slot, so the same song can be queued twice. */
  uid: string;
  playSessionId: string;
  /** Added with "Add to queue": plays before the rest of the album or playlist, in the order added. */
  queued?: boolean;
}

export type RepeatMode = 'none' | 'all' | 'single';

interface PlayerState {
  queue: QueueEntry[];
  index: number;
  playing: boolean;
  buffering: boolean;
  position: number;
  duration: number;
  repeat: RepeatMode;
  shuffle: boolean;
  /** Queue order before shuffle was turned on, so it can be restored. */
  unshuffledOrder: string[];
  /** What the queue was started from, shown on Now Playing, e.g. "Radio: Reckoner". */
  source: string | null;
}

export const usePlayer = create<PlayerState>(() => ({
  queue: [],
  index: 0,
  playing: false,
  buffering: false,
  position: 0,
  duration: 0,
  repeat: 'none',
  shuffle: false,
  unshuffledOrder: [],
  source: null,
}));

export const useCurrentTrack = () => usePlayer((s) => s.queue[s.index] as QueueEntry | undefined);

export function toTrack(item: Item): Track {
  return {
    id: item.Id,
    name: item.Name,
    // Artists is in tag order; Jellyfin 10.11 lists ArtistItems in database order.
    artist: item.Artists?.join(', ') || item.ArtistItems?.map((a) => a.Name).join(', ') || item.AlbumArtist || 'Unknown artist',
    // Jellyfin 10.11 lists ArtistItems in database order; the main artist is the first name in Artists.
    artistId: (item.ArtistItems?.find((a) => a.Name.trim().toLowerCase() === item.Artists?.[0]?.trim().toLowerCase()) ?? item.ArtistItems?.[0])?.Id ?? item.AlbumArtists?.[0]?.Id,
    album: item.Album,
    albumId: item.AlbumId,
    albumArtist: item.AlbumArtist,
    hasLyrics: item.HasLyrics,
    disc: item.ParentIndexNumber,
    trackNumber: item.IndexNumber,
    duration: ticksToSeconds(item.RunTimeTicks),
    imageUrl: imageUrl(item, 600),
    isFavorite: item.UserData?.IsFavorite,
  };
}

// ---------- Casting (musicCast.ts registers this; avoids an import cycle) ----------

/** The music on a Cast device. The public controls hand over to it while `active()`. */
export interface MusicRemote {
  /** The music is on the TV: the controls drive it. */
  active(): boolean;
  /** A Cast device is connected and free for music: the next play goes there. */
  ready(): boolean;
  /** Plays the phone's queue on the TV from the current song, `startTime` seconds in. */
  start(startTime: number): void;
  toggle(): void;
  pause(): void;
  next(): void;
  previous(): void;
  seek(seconds: number): void;
  skipTo(index: number): void;
  /** Upcoming songs or repeat changed: the TV's queue follows. */
  queueChanged(): void;
  /** The queue is being cleared (sign-out): stop the TV and disconnect. */
  stop(): void;
}

let cast: MusicRemote | undefined;
const remote = () => (cast?.active() ? cast : undefined);
/** Connected to a free Cast device: starting playback sends the music there instead. */
const castReady = () => (cast && !cast.active() && cast.ready() ? cast : undefined);

// ---------- Native playlist ----------

let native: AudioPlaylist | null = null;
let lockScreenActive = false;

/**
 * Music's audio mode. `doNotMixPersistent`: other apps' audio stops ours and ours stops theirs; on
 * Android it holds full (not short-term) audio focus, as a music player should.
 */
const AUDIO_MODE = { playsInSilentMode: true, shouldPlayInBackground: true, interruptionMode: 'doNotMixPersistent' } as const;

/**
 * Sets the music's audio mode again. Called before every play from paused: on iPhone, expo-video changes
 * the shared audio session while a video plays (our expo-audio patch also checks this natively).
 */
function applyAudioMode() {
  setAudioModeAsync(AUDIO_MODE).catch((err) => console.warn('Player: audio mode failed', err));
}

/** Start the phone's player from paused (not casting). A failed song is reloaded by the patched native player. */
function resume(p: AudioPlaylist) {
  applyAudioMode();
  wanted = true;
  p.play();
}

// ---------- Songs that fail or run past their end ----------

/** Which songs failed and how often, and what to do about the next failure (playFailures.ts). */
const failures = new PlayFailures();
/** When the phone's player was last seen playing (a failure right after that is retried automatically). */
let lastPlayingAt = 0;
/**
 * The person is trying to play: set by every play, skip and resume, cleared by a pause they made. A song
 * that fails while this is set is retried and then skipped; one that fails while paused waits for Play.
 */
let wanted = false;
/** The queue slot already moved on for running past its end (once per play-through of the song). */
let overrunUid: string | null = null;
/** Seconds past the song's length (Jellyfin's, or the player's if longer) before it counts as finished. */
const OVERRUN_GRACE_S = 3;

/** Moves past the current song the way its natural end would (repeat one: from the start). */
function finishSong(index: number, why: string) {
  const { queue, repeat } = usePlayer.getState();
  const p = playlist();
  console.warn(`Player: ${why}, moving on`, queue[index]?.name);
  safe(why, () => {
    if (repeat === 'single') void p.seekTo(0).catch(() => undefined);
    else if (index < queue.length - 1 || repeat === 'all') {
      p.next();
      p.play();
    } else p.pause();
  });
}

/**
 * The current song won't load, or its stream broke (DESIGN.md "A song that can't play"). Tried once
 * more, then skipped with a Toast naming it; when nothing follows, or several in a row have failed, the
 * player stops and an Alert says so. While paused, nothing: the next Play tries again.
 */
function songFailed(index: number, error: unknown) {
  const { queue, repeat } = usePlayer.getState();
  const entry = queue[index];
  console.warn('Player: song failed', error);
  if (!entry) return;
  const trying = wanted || Date.now() - lastPlayingAt <= 5_000;
  const hasNext = index < queue.length - 1 || (repeat === 'all' && queue.length > 1);
  const action = failures.failed(entry.uid, trying, hasNext, Date.now());
  if (action === 'retry') return safe('retry failed song', () => playlist().play());
  if (action === 'skip') {
    console.warn('Player: song failed twice, moving on', entry.name);
    showToast(`Couldn't play \u201c${entry.name}\u201d. Skipped.`);
    // Not finishSong: with repeat-one on, a song that can't load would be tried forever.
    return safe('skip failed song', () => {
      const p = playlist();
      p.next();
      p.play();
    });
  }
  if (action !== 'stop') return;
  wanted = false;
  safe('stop after failures', () => playlist().pause());
  usePlayer.setState({ playing: false, buffering: false });
  Alert.alert("Couldn't play this", 'Check your connection and try again.');
}

/**
 * A song playing well past its length: the stream didn't end where it should (seen as the start of the
 * song playing again with the clock still running). Treated as the end of the song, once.
 */
function checkOverrun(status: AudioPlaylistStatus, entry: QueueEntry | undefined) {
  if (!entry) return;
  if (overrunUid === entry.uid) {
    if (status.currentTime < OVERRUN_GRACE_S) overrunUid = null; // started again (repeat one)
    return;
  }
  const length = Math.max(status.duration || 0, entry.duration || 0);
  if (!status.playing || length <= 0 || status.currentTime <= length + OVERRUN_GRACE_S) return;
  overrunUid = entry.uid;
  finishSong(status.currentIndex, 'song ran past its end');
}

/**
 * iPhone: whether the native player is really playing. The shown state comes from status events,
 * which can lag (another app's audio paused us). Android sends a status on every play/pause change,
 * and reading native state there blocks its main thread, so Android uses the shown state.
 */
function nativePlaying(p: AudioPlaylist, shown: boolean): boolean {
  if (Platform.OS !== 'ios') return shown;
  try {
    return p.playing;
  } catch {
    return shown;
  }
}

// Back in the app on iPhone: show what the player is really doing (it may have been paused or resumed
// by another app's audio, a call or Siri while we were away).
if (Platform.OS === 'ios') {
  AppState.addEventListener('change', (state) => {
    if (state !== 'active' || !native || remote()) return;
    safe('status after returning', () => onStatus(native!.currentStatus));
  });
}

/**
 * Resume listening: the queue from last time is shown (paused, at its saved moment) but not loaded into
 * the phone's player yet. Nothing is fetched and no other app's audio is touched until the person plays,
 * skips or edits it: the first use of `playlist()` loads it (`wake`).
 */
let dormant = false;

/**
 * Loads the restored queue into the phone's player, paused at the saved song and moment.
 * `leaving`: the person is moving off the saved moment (Next, Previous, a song picked in Up next), so the
 * saved moment is dropped instead of being sought. A seek still on its way when the song changes lands
 * on the new song (owner's iPhone, 2026-12-27: Next started the next song 7 seconds in).
 */
function wake(p: AudioPlaylist, leaving: boolean) {
  dormant = false;
  const { queue, index, repeat } = usePlayer.getState();
  const position = leaving ? 0 : usePlayer.getState().position;
  const entry = queue[index];
  if (!entry) return;
  safe('load saved queue', () => {
    p.clear();
    queue.forEach((e) => p.add(toSource(e)));
    p.loop = repeat;
    p.skipTo(index);
    if (!leaving) p.seekTo(position).catch(() => undefined);
    p.pause();
  });
  // Nothing is counted or shown on the lock screen until it plays; the seek lands once the song has loaded.
  quietUid = entry.uid;
  restoring = leaving ? null : { index, position, seeked: false, saved: true };
  if (leaving) usePlayer.setState({ position: 0 });
}

/** The phone's player. `leaving`: see `wake` (only matters for a restored queue not yet loaded). */
function playlist(leaving = false): AudioPlaylist {
  if (!native) {
    applyAudioMode();
    native = createAudioPlaylist({ updateInterval: 500 });
    native.addListener('playlistStatusUpdate', onStatus);
    native.addListener('trackChanged', ({ currentIndex }) => !remote() && !dormant && syncCurrent(currentIndex));
    // Shuffle / repeat pressed on Android's lock screen or media notification (our expo-audio patch).
    (native as unknown as { addListener(e: string, fn: (ev: { command: string }) => void): void }).addListener(
      'lockScreenCommand',
      ({ command }) => {
        if (command === 'shuffle') player.toggleShuffle();
        if (command === 'repeat') player.cycleRepeat();
      },
    );
  }
  if (dormant) wake(native, leaving);
  return native;
}

// Load what this phone played recently as soon as the app starts, so the first shuffle knows it.
loadRecentPlays();

const toEntry = (t: Track): QueueEntry => ({ ...t, uid: randomId(), playSessionId: randomId() });
/**
 * Run a native player call that isn't needed for the music to keep playing (lock screen
 * updates). If it throws, log it and carry on rather than closing the app.
 */
function safe(what: string, fn: () => void) {
  try {
    fn();
  } catch (err) {
    console.warn(`Player: ${what} failed`, err);
  }
}

// Downloaded songs play from the phone (no connection needed); the rest stream.
const toSource = (e: QueueEntry) => ({ uri: localUri(e.id) ?? streamUrl(e.id, e.playSessionId), name: e.name });

/** Shuffle that plays recently heard songs last and spreads artists out (see shuffle.ts). */
const smartShuffle = <T extends { id: string; artist: string }>(list: T[]): T[] => {
  const recent = recentlyPlayed();
  return freshShuffle(list, (id) => playedRecently(recent, id));
};

// ---------- Status, lock screen and Jellyfin reporting ----------

/**
 * The song being listened to on this phone and its play count (playCount.ts): Jellyfin hears nothing about it
 * until it has played 30 s (or, if shorter, to its end). Handed to the TV and back while casting.
 */
let listening: SongPlay<QueueEntry> | null = null;
/** Back from casting, paused on this song: its listening starts when it plays here (or another song does). */
let quietUid: string | null = null;
/**
 * Back from casting, paused: the song and moment the TV had reached. Until the phone's player has loaded
 * that song and the seek has landed, its status (0:00, buffering) is not shown.
 * `saved`: a queue restored from last time (Resume listening). It may start playing before the song has
 * loaded, so the seek is still made while it plays; if it hasn't landed after a few seconds, it's dropped.
 */
let restoring: { index: number; position: number; seeked: boolean; saved?: boolean; waited?: number } | null = null;

/** How the phone reports a song to Jellyfin (play counts, "recently played", resume points, scrobblers). */
function phoneSender(e: QueueEntry) {
  // Downloaded songs are still reported (play counts, mixes); offline the report just fails quietly.
  return (event: 'start' | 'progress' | 'stopped', positionSeconds: number, isPaused: boolean) =>
    reportPlayback(event, { itemId: e.id, positionSeconds, isPaused, playSessionId: e.playSessionId, playMethod: localUri(e.id) ? 'DirectPlay' : undefined });
}

/** The phone's song is over (another song, sign-out): "stopped" at its own last moment, if it counted. */
function finishListening(natural?: boolean) {
  const l = listening;
  listening = null;
  l?.finish(natural);
}

/**
 * Lock screen buttons. On Android, shuffle and repeat show as extra buttons
 * (patches/expo-audio+*.patch). iPhones only ever show previous / play / next there.
 */
function lockScreenOptions() {
  const { shuffle, repeat } = usePlayer.getState();
  return {
    showNextTrack: true,
    showPreviousTrack: true,
    ...(Platform.OS === 'android' ? { shuffleButton: shuffle ? 'on' : 'off', repeatButton: repeat } : {}),
  };
}

/** Redraw the lock screen buttons after shuffle or repeat changes. */
function refreshLockScreenButtons() {
  if (!lockScreenActive || !native || Platform.OS !== 'android') return;
  const p = native as unknown as { updateLockScreenOptions?: (o: ReturnType<typeof lockScreenOptions>) => void };
  safe('lock screen buttons', () => p.updateLockScreenOptions?.(lockScreenOptions()));
}

function lockScreenMeta(e: QueueEntry) {
  return { title: e.name, artist: e.artist, albumTitle: e.album, artworkUrl: e.imageUrl };
}

/** Called whenever the current track may have changed. Reports to Jellyfin and updates the lock screen. */
function syncCurrent(index: number) {
  const { queue } = usePlayer.getState();
  const entry = queue[index];
  usePlayer.setState({ index });
  // Casting: musicCast.ts reports and the TV shows what's playing.
  if (remote() || !entry || entry.uid === listening?.uid) return;
  if (entry.uid === quietUid && !usePlayer.getState().playing) return;
  quietUid = null;

  // The last song stops at its own last moment (or its length if it ended), never this song's position.
  finishListening();
  // Jellyfin hears about this song once it has played 30 s (playCount.ts); the phone's own recent list
  // (keeps just-played songs out of shuffle) notes it now.
  listening = new SongPlay(entry, phoneSender(entry));
  notePlayed(entry.id);

  const p = playlist();
  if (!lockScreenActive) {
    safe('lock screen setup', () => p.setActiveForLockScreen(true, lockScreenMeta(entry), lockScreenOptions()));
    lockScreenActive = true;
  } else {
    safe('lock screen update', () => p.updateLockScreenMetadata(lockScreenMeta(entry)));
  }
}

function onStatus(status: AudioPlaylistStatus) {
  // Casting: the paused phone player's status would overwrite the TV's.
  if (remote() || dormant) return;
  if (status.playing) lastPlayingAt = Date.now();
  // Sound is really coming out: earlier failures weren't the connection.
  if (status.playing && !status.isBuffering && status.currentTime > 1) failures.playedFine();
  // A failed stream (Android sends { message, code }, our iOS patch a message).
  const error = (status as AudioPlaylistStatus & { error?: unknown }).error;
  if (error) songFailed(status.currentIndex, error);
  if (restoring) {
    const r = restoring;
    if (status.currentIndex !== r.index || (status.playing && !r.saved)) restoring = null;
    else {
      // Seek again once the song has loaded (a seek before that can be dropped).
      if (status.isLoaded && !r.seeked) {
        r.seeked = true;
        playlist().seekTo(r.position).catch(() => undefined);
      } else if (status.isLoaded && (Math.abs(status.currentTime - r.position) < 1.5 || (r.saved && status.currentTime > r.position))) restoring = null;
      else if (r.saved && r.seeked && status.playing && (r.waited = (r.waited ?? 0) + 1) > 6) restoring = null;
      if (restoring) {
        // The saved moment stays on screen; play/pause and the spinner follow the player.
        if (r.saved) usePlayer.setState({ playing: status.playing, buffering: status.isBuffering });
        return;
      }
    }
  }
  const prev = usePlayer.getState();
  if (endedUid) {
    // Still the ended queue, and nothing is playing: keep the settled screen.
    if (!status.playing && prev.queue[prev.index]?.uid === endedUid) return;
    endedUid = null;
  }
  if (isQueueEnd(status, prev.queue.length, prev.repeat) && prev.queue[status.currentIndex]) {
    const entry = prev.queue[status.currentIndex];
    // Count the listening to its end first (a short song counts now).
    if (listening?.uid === entry.uid) {
      listening.observe(status.currentTime, status.playing, Date.now(), false);
      finishListening(true);
    }
    endedUid = entry.uid;
    wanted = false;
    lastPlayingAt = 0;
    usePlayer.setState({ playing: false, buffering: false, position: 0, duration: status.duration || entry.duration || 0 });
    return;
  }
  usePlayer.setState({
    playing: status.playing,
    buffering: status.isBuffering,
    position: status.currentTime,
    duration: status.duration || prev.queue[status.currentIndex]?.duration || 0,
  });
  checkOverrun(status, prev.queue[status.currentIndex]);
  if (status.currentIndex !== prev.index) syncCurrent(status.currentIndex);
  // Back from casting (or after the queue ended), nothing is counted until the song plays again here.
  else if (status.playing && !listening) {
    quietUid = null;
    syncCurrent(status.currentIndex);
  }

  // Count the listening (only this song's own positions: a status with a new index is the next song's).
  const l = listening;
  if (!l || prev.queue[status.currentIndex]?.uid !== l.uid) return;
  const now = Date.now();
  l.observe(status.currentTime, status.playing, now, usePlayer.getState().repeat === 'single');
  // The last song of the queue played to its end: it's over (a short one counts now).
  if (status.didJustFinish) return finishListening(true);
  // Keep Jellyfin's "now playing" and resume position fresh (once it has heard of the song).
  const pausedChanged = status.playing !== prev.playing;
  if (l.counted && (pausedChanged || l.progressDue(now))) l.progress(status.currentTime, !status.playing, now);
}

/**
 * After a queue edit. Edits only ever touch songs after the current one, so the
 * current index doesn't change. We don't read it back from the native player:
 * on Android that read blocks on the main thread and can stall or crash mid
 * track change.
 */
function afterEdit(queue: QueueEntry[]) {
  const { index } = usePlayer.getState();
  usePlayer.setState({ queue });
  syncCurrent(index);
  remote()?.queueChanged();
}

/**
 * Replace everything after position `from` (which must be after the current song)
 * with `tail`, using only remove-from-the-end and append. Inserting into the native
 * playlist rebuilds it on iOS, which restarts the current song; removing later
 * songs and appending don't.
 */
function rewriteTail(from: number, tail: QueueEntry[]) {
  const { queue, index } = usePlayer.getState();
  if (from <= index) return;
  const p = playlist();
  for (let i = queue.length - 1; i >= from; i--) p.remove(i);
  tail.forEach((e) => p.add(toSource(e)));
  afterEdit([...queue.slice(0, from), ...tail]);
}

// ---------- Public controls ----------

let shuffleRefiner: ((upcoming: QueueEntry[]) => void) | undefined;

// Counts every play(), so slow starts (radio) can tell that something else started meanwhile.
let playCount = 0;

// The queue slot whose song played to its end with nothing after it (repeat off). The native player
// has nothing loaded then: an iPhone reports "buffering" at 0:00 for good, and Play does nothing. So
// the screen settles as paused at 0:00, later statuses are not shown, and Play starts that song again.
let endedUid: string | null = null;

// The queue slot the person chose to stop after (Clear in Up next, or removing every upcoming song):
// radio doesn't carry on from it (radio.ts).
let endsAfterUid: string | null = null;

export const player = {
  /** Changes each time the queue is replaced, added to or stopped. */
  playGeneration: () => playCount,

  /**
   * Replace the queue and start playing. With `order` (positions in `tracks`, e.g. a shuffle from the
   * server that keeps similar-sounding songs together), that order is used instead of shuffling here.
   */
  play(tracks: Track[], startIndex = 0, opts: { shuffle?: boolean; source?: string; order?: number[]; paused?: boolean } = {}) {
    if (!tracks.length) return;
    playCount++;
    dormant = false;
    restoring = null;
    failures.reset();
    overrunUid = null;
    endedUid = null;
    let entries = tracks.map(toEntry);
    const unshuffledOrder = entries.map((e) => e.uid);
    const order = opts.order;
    if (opts.shuffle && order && order.length === entries.length && new Set(order).size === order.length) {
      entries = order.map((i) => entries[i]);
      startIndex = 0;
    } else if (opts.shuffle) {
      // Start with the chosen track (if any), then shuffle the rest.
      const first = startIndex > 0 ? entries.splice(startIndex, 1) : [];
      entries = [...first, ...smartShuffle(entries)];
      startIndex = 0;
    }
    const p = playlist();
    p.clear();
    entries.forEach((e) => p.add(toSource(e)));
    usePlayer.setState({ queue: entries, shuffle: Boolean(opts.shuffle), unshuffledOrder, position: 0, source: opts.source ?? null });
    p.skipTo(startIndex);
    const tv = remote() ?? castReady();
    if (tv) {
      // Casting (or connected): the new queue plays on the TV; the phone's copy stays paused.
      usePlayer.setState({ index: startIndex, position: 0, duration: entries[startIndex]?.duration ?? 0 });
      tv.start(0);
      return;
    }
    applyAudioMode();
    // `paused`: loaded and left paused (a paused song cast from the phone: tv/lib/castMusic.ts). Playing it
    // first and pausing after let a moment of sound out.
    wanted = !opts.paused;
    if (opts.paused) p.pause();
    else p.play();
    syncCurrent(startIndex);
    refreshLockScreenButtons();
  },

  /**
   * Like Spotify: added songs play after the current one and after anything added
   * before them, but before the rest of the album or playlist. (There's no separate
   * "Play next"; reordering is done by dragging in the queue.)
   */
  addToQueue(tracks: Track[]) {
    playCount++; // a radio still loading mustn't replace what was just queued
    const { queue, index, unshuffledOrder } = usePlayer.getState();
    if (!queue.length) return player.play(tracks);
    const entries = tracks.map((t) => ({ ...toEntry(t), queued: true }));
    let at = index + 1;
    while (queue[at]?.queued) at++;
    usePlayer.setState({ unshuffledOrder: [...unshuffledOrder, ...entries.map((e) => e.uid)] });
    rewriteTail(index + 1, [...queue.slice(index + 1, at), ...entries, ...queue.slice(at)]);
    // Confirm, since nothing on screen changes when this comes from a song menu.
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
    AccessibilityInfo.announceForAccessibility(tracks.length === 1 ? 'Added to queue' : `${tracks.length} songs added to queue`);
  },

  /**
   * The current song stays as it is and `tracks` replace everything after it (radio started from the
   * song that's playing). With `startNext`, the first of them starts now (the current song had ended).
   */
  continueWith(tracks: Track[], opts: { source?: string; startNext?: boolean } = {}) {
    const { queue, index } = usePlayer.getState();
    if (!queue.length || dormant) return player.play(tracks, 0, { source: opts.source });
    if (!tracks.length) return;
    playCount++;
    const entries = tracks.map(toEntry);
    usePlayer.setState({ shuffle: false, unshuffledOrder: [...queue.slice(0, index + 1), ...entries].map((e) => e.uid), source: opts.source ?? null });
    rewriteTail(index + 1, entries);
    if (opts.startNext) player.skipTo(index + 1);
  },

  /**
   * Quietly adds songs after everything else (the DJ topping itself up). Unlike Add to queue, it
   * doesn't jump ahead, confirm, or cancel a radio that's loading.
   */
  appendToEnd(tracks: Track[]) {
    const { queue, unshuffledOrder } = usePlayer.getState();
    if (!queue.length || !tracks.length) return;
    const entries = tracks.map(toEntry);
    const p = playlist();
    entries.forEach((e) => p.add(toSource(e)));
    usePlayer.setState({ unshuffledOrder: [...unshuffledOrder, ...entries.map((e) => e.uid)] });
    afterEdit([...queue, ...entries]);
  },

  /** Remove an upcoming song by its queue slot (songs already played stay, so the current song never restarts). */
  remove(uid: string) {
    const { queue, index } = usePlayer.getState();
    const i = queue.findIndex((e) => e.uid === uid);
    if (i > index) player.removeAt(i);
  },

  removeAt(i: number) {
    const { queue, index } = usePlayer.getState();
    if (i <= index || i >= queue.length) return;
    playlist().remove(i);
    afterEdit(queue.filter((_, j) => j !== i));
    if (queue.length - 1 === index + 1) endsAfterUid = queue[index]?.uid ?? null;
  },

  /** Reorder upcoming songs (drag in the queue). The playing song keeps playing. */
  move(from: number, to: number) {
    const { queue, index } = usePlayer.getState();
    if (from <= index || to <= index || from === to || to >= queue.length) return;
    const next = [...queue];
    const [entry] = next.splice(from, 1);
    next.splice(to, 0, entry);
    const start = Math.min(from, to);
    rewriteTail(start, next.slice(start));
  },

  /** Drop everything after the current track. */
  clearUpcoming() {
    const { queue, index } = usePlayer.getState();
    const p = playlist();
    for (let i = queue.length - 1; i > index; i--) p.remove(i);
    endsAfterUid = queue[index]?.uid ?? null;
    afterEdit(queue.slice(0, index + 1));
  },

  skipTo(i: number) {
    restoring = null;
    endedUid = null;
    const tv = remote() ?? castReady();
    if (tv) {
      const { queue } = usePlayer.getState();
      if (!queue[i]) return;
      if (tv === remote()) return tv.skipTo(i);
      playlist(true).skipTo(i);
      usePlayer.setState({ index: i, position: 0, duration: queue[i].duration });
      return tv.start(0);
    }
    const p = playlist(true);
    p.skipTo(i);
    applyAudioMode();
    wanted = true;
    p.play();
    syncCurrent(i);
  },

  pause() {
    const tv = remote();
    if (tv) return tv.pause();
    // Always, even if it looks paused: the shown state can lag, and on Android it also cancels an
    // automatic resume after a call.
    wanted = false;
    lastPlayingAt = 0; // a failure right after a pause isn't retried
    if (native) native.pause();
  },

  toggle() {
    const tv = remote();
    if (tv) return tv.toggle();
    const { playing, position } = usePlayer.getState();
    const free = !playing ? castReady() : undefined;
    if (free) return free.start(position);
    // The queue played to its end: Play starts its last song again (the player has nothing loaded).
    if (endedUid) return player.skipTo(usePlayer.getState().index);
    const p = playlist();
    // Ask the player itself (iPhone): if the screen still says "playing" but another app's audio paused
    // it, this tap plays instead of pausing a paused player (which did nothing, until a restart).
    const reallyPlaying = nativePlaying(p, playing);
    if (reallyPlaying !== playing) usePlayer.setState({ playing: reallyPlaying });
    if (reallyPlaying) {
      wanted = false;
      lastPlayingAt = 0;
      p.pause();
    } else {
      // Back from casting and not loaded yet: start from where the TV was.
      if (restoring) safe('seek after casting', () => void p.seekTo(restoring!.position).catch(() => undefined));
      resume(p);
    }
  },

  next() {
    restoring = null;
    const tv = remote();
    if (tv) return tv.next();
    playlist(true).next();
  },

  /** Restart the track if we're more than 3s in, otherwise go back one. */
  previous() {
    restoring = null;
    const tv = remote();
    if (tv) return tv.previous();
    // Read before the player loads a restored queue (that drops the saved moment).
    const { position, index } = usePlayer.getState();
    // After the queue's end nothing is loaded: go to the song before (or start this one again).
    if (endedUid) return player.skipTo(Math.max(0, index - 1));
    const p = playlist(true);
    if (position > 3 || index === 0) {
      listening?.seekTo(0, Date.now());
      p.seekTo(0);
    } else p.previous();
  },

  seek(seconds: number) {
    restoring = null;
    usePlayer.setState({ position: seconds });
    const tv = remote();
    if (tv) return tv.seek(seconds);
    // Nothing is loaded after the queue's end: the bar stays at the start until Play.
    if (endedUid) return void usePlayer.setState({ position: 0 });
    listening?.seekTo(seconds, Date.now());
    playlist().seekTo(seconds);
  },

  cycleRepeat() {
    const order: RepeatMode[] = ['none', 'all', 'single'];
    const repeat = order[(order.indexOf(usePlayer.getState().repeat) + 1) % order.length];
    playlist().loop = repeat;
    usePlayer.setState({ repeat });
    refreshLockScreenButtons();
    remote()?.queueChanged();
  },

  /** Shuffles only what's coming up; turning it off restores the original order. */
  toggleShuffle() {
    const { queue, index, shuffle, unshuffledOrder } = usePlayer.getState();
    // Songs added with "Add to queue" stay at the front, in order; only the rest gets shuffled.
    let firstRest = index + 1;
    while (queue[firstRest]?.queued) firstRest++;
    const added = queue.slice(index + 1, firstRest);
    const upcoming = queue.slice(firstRest);
    let reordered: QueueEntry[];
    if (!shuffle) {
      usePlayer.setState({ unshuffledOrder: queue.map((e) => e.uid) });
      reordered = smartShuffle(upcoming);
    } else {
      const byUid = new Map(upcoming.map((e) => [e.uid, e]));
      const currentPos = unshuffledOrder.indexOf(queue[index]?.uid ?? '');
      const restored = unshuffledOrder.slice(currentPos + 1).flatMap((uid) => (byUid.has(uid) ? [byUid.get(uid)!] : []));
      const extra = upcoming.filter((e) => !unshuffledOrder.includes(e.uid));
      reordered = [...restored, ...extra];
    }
    reordered = [...added, ...reordered];
    usePlayer.setState({ shuffle: !shuffle });
    rewriteTail(index + 1, reordered);
    refreshLockScreenButtons();
    // Turned on: the phone's shuffle plays right away; a smoother order may follow (see shufflePlay.ts).
    if (!shuffle) shuffleRefiner?.(reordered.slice(added.length));
  },

  /** Lets shufflePlay.ts improve a fresh shuffle once the server answers (avoids an import cycle). */
  setShuffleRefiner(fn: (upcoming: QueueEntry[]) => void) {
    shuffleRefiner = fn;
  },

  /**
   * Re-orders the shuffled upcoming songs (not ones added with Add to queue) to `uids`, if shuffle is
   * still on and they're still exactly the songs waiting. Returns false when anything changed meanwhile.
   */
  reorderUpcoming(uids: string[]): boolean {
    const { queue, index, shuffle } = usePlayer.getState();
    if (!shuffle) return false;
    let firstRest = index + 1;
    while (queue[firstRest]?.queued) firstRest++;
    const rest = queue.slice(firstRest);
    const byUid = new Map(rest.map((e) => [e.uid, e]));
    if (rest.length !== uids.length || !uids.every((u) => byUid.has(u))) return false;
    rewriteTail(firstRest, uids.map((u) => byUid.get(u)!));
    return true;
  },

  /**
   * Resume listening: shows a saved queue, paused at `position` seconds into `tracks[index]`, without
   * playing or loading anything (see `dormant`). Only when nothing is queued, or over an earlier restored
   * queue that hasn't been touched; anything the person started themselves is never replaced (returns
   * false). `order`: the order before shuffle, as places in `tracks`.
   */
  restore(
    tracks: (Track & { queued?: boolean })[],
    index: number,
    position: number,
    opts: { source?: string | null; shuffle?: boolean; repeat?: RepeatMode; order?: number[] } = {},
  ): boolean {
    if (usePlayer.getState().queue.length && !dormant) return false;
    if (remote() || !tracks[index]) return false;
    // Shown again over an untouched restored queue (its songs were checked against the library): a song
    // still in the same place keeps its slot id, so anything tied to it (the sleep timer) carries on.
    const shown = dormant ? usePlayer.getState().queue : [];
    const entries = tracks.map((t, i) => ({
      ...toEntry(t),
      ...(shown[i]?.id === t.id ? { uid: shown[i].uid, playSessionId: shown[i].playSessionId } : {}),
      ...(t.queued ? { queued: true } : {}),
    }));
    const order = opts.order?.length ? opts.order.flatMap((i) => (entries[i] ? [entries[i].uid] : [])) : entries.map((e) => e.uid);
    restoring = null;
    failures.reset();
    overrunUid = null;
    dormant = true;
    usePlayer.setState({
      queue: entries,
      index,
      playing: false,
      buffering: false,
      position,
      duration: entries[index].duration,
      repeat: opts.repeat ?? 'none',
      shuffle: Boolean(opts.shuffle),
      unshuffledOrder: order,
      source: opts.source ?? null,
    });
    return true;
  },

  /** A restored queue the person hasn't played, skipped or edited yet. */
  dormant: () => dormant,

  /** The queue has played to its end and stopped (until Play, another song or a new queue). */
  ended: () => Boolean(endedUid),

  /** The queue slot the person emptied Up next behind: the music ends with it. */
  endsAfter: () => endsAfterUid,

  stop() {
    playCount++; // and mustn't start playing after sign-out
    dormant = false;
    wanted = false;
    restoring = null;
    failures.reset();
    overrunUid = null;
    remote()?.stop();
    finishListening();
    if (native) {
      native.pause();
      native.clear();
      native.clearLockScreenControls();
      lockScreenActive = false;
    }
    usePlayer.setState({ queue: [], index: 0, playing: false, position: 0, duration: 0, shuffle: false, unshuffledOrder: [], source: null });
  },

  /** Keep the heart icon in sync everywhere the track appears in the queue. */
  markFavorite(trackId: string, isFavorite: boolean) {
    usePlayer.setState((s) => ({ queue: s.queue.map((e) => (e.id === trackId ? { ...e, isFavorite } : e)) }));
  },
};

/**
 * For musicCast.ts only: hands playback to a Cast device and takes it back. Not for screens (they use
 * `player`, which follows the TV by itself while casting).
 */
export const castBridge = {
  register(r: MusicRemote) {
    cast = r;
  },

  /**
   * The music is moving to the TV: the phone's player pauses and leaves the lock screen. Returns the song
   * this phone was listening to with its play count (whether or not "start" went out yet), so the TV's
   * listening adds to it (20 s here + 10 s there = one play) and its reports carry on under its session.
   */
  handOff(): SongPlay<QueueEntry> | null {
    // A queue restored from last time: sending it to the TV is using it (it loads here, paused, so it
    // saves, the DJ tops it up and it can come back to the phone).
    if (dormant) playlist();
    restoring = null;
    const was = listening;
    listening = null;
    if (native) {
      safe('pause for casting', () => native!.pause());
      safe('lock screen clear', () => native!.clearLockScreenControls());
      lockScreenActive = false;
    }
    return was;
  },

  /** What the TV is doing, shown everywhere the phone's player would be. */
  show(patch: Partial<Pick<PlayerState, 'index' | 'playing' | 'buffering' | 'position' | 'duration'>>) {
    usePlayer.setState(patch);
  },

  /**
   * Casting ended: the phone's player picks up at queue[index], `position` seconds in, paused unless
   * `play` (the TV couldn't play it, so the phone carries on). Back on the lock screen either way.
   * `keep`: the TV's listening of this song, which carries on here (same session and play count: no second
   * "start", and time there plus time here adds up to one play).
   */
  takeBack(index: number, position: number, play = false, keep: SongPlay<QueueEntry> | null = null) {
    const { queue } = usePlayer.getState();
    const entry = queue[index];
    endedUid = null;
    usePlayer.setState({ index, position, playing: false, buffering: false, duration: entry?.duration ?? 0 });
    if (!entry) return;
    const kept = keep?.uid === entry.uid;
    quietUid = play || kept ? null : entry.uid;
    restoring = play ? null : { index, position, seeked: false };
    if (kept) {
      listening = keep;
      keep.send = phoneSender(entry);
      keep.seekTo(position, Date.now());
      if (keep.counted) keep.progress(position, !play, Date.now());
    }
    const p = playlist();
    safe('back from casting', () => {
      p.skipTo(index);
      p.seekTo(position).catch(() => undefined);
      if (play) {
        applyAudioMode();
        p.play();
      } else p.pause();
    });
    safe('lock screen setup', () => p.setActiveForLockScreen(true, lockScreenMeta(entry), lockScreenOptions()));
    lockScreenActive = true;
    if (play && !kept) syncCurrent(index);
  },

  /** The phone hasn't finished picking up the song from the TV yet. */
  restoring: () => restoring !== null,
};
