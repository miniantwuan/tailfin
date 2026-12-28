// Music cast into the TV app (owner, 2026-12-26: "Music in TV app, now"). The TV app plays the songs
// itself, on its own Now Playing screen with its own sign-in; the phone hands it the queue and follows it
// over the app's own Cast message channel (castTypes.ts CAST_NAMESPACE), not Google's media queue, which
// the TV app's receiver doesn't have. This file holds the messages and the two pure halves of the
// conversation, so both ends agree and both can be tested (test/castMusicRules.test.mjs):
// - the TV's half: what to tell the phone about its player (tvMusicState);
// - the phone's half: that report as the Cast status musicCast.ts already follows (statusFromTv).
// No address and no token ever travels in a message: songs go by their Jellyfin id.
import type { CastStatus } from './castTypes';

/** One song of the phone's queue: its queue slot (QueueEntry.uid) and its Jellyfin item id. */
export interface CastSong {
  uid: string;
  id: string;
}

/** Phone -> TV. */
export type ToTv =
  | { type: 'hello?' }
  /** "Tell me again what you are playing" (the phone was away: locked, or its connection dropped). */
  | { type: 'music.state?' }
  | { type: 'music.load'; items: CastSong[]; index: number; position: number; autoplay: boolean; repeat: 'off' | 'single' }
  | { type: 'music.insert'; items: CastSong[]; before: string | null }
  | { type: 'music.play' | 'music.pause' | 'music.next' | 'music.previous' | 'music.stop' }
  | { type: 'music.seek'; position: number };

/** TV -> phone: what the TV's player is doing with the phone's queue. */
export interface TvMusicState {
  type: 'music.state';
  /** The phone's uid of the song on the TV; null when the TV plays nothing of the phone's. */
  uid: string | null;
  state: 'playing' | 'paused' | 'buffering' | 'idle';
  /** Why it is idle: the queue ran out, it couldn't play, or the TV went on to something else. */
  idle?: 'finished' | 'error' | 'interrupted';
  position: number;
  duration: number;
  repeat: 'off' | 'single';
}

const songs = (v: unknown): CastSong[] =>
  Array.isArray(v)
    ? v.flatMap((x) => {
        const s = x as Partial<CastSong> | null;
        return s && typeof s.uid === 'string' && s.uid && typeof s.id === 'string' && s.id ? [{ uid: s.uid, id: s.id }] : [];
      })
    : [];
const num = (v: unknown, fallback = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

/** A message from the phone, checked; null for anything else (the TV ignores it). */
export function readToTv(m: Record<string, unknown>): ToTv | null {
  switch (m.type) {
    case 'music.load': {
      const items = songs(m.items);
      const index = Math.floor(num(m.index));
      if (!items.length || index < 0 || index >= items.length) return null;
      return { type: 'music.load', items, index, position: Math.max(0, num(m.position)), autoplay: m.autoplay !== false, repeat: m.repeat === 'single' ? 'single' : 'off' };
    }
    case 'music.insert': {
      const items = songs(m.items);
      return items.length ? { type: 'music.insert', items, before: typeof m.before === 'string' && m.before ? m.before : null } : null;
    }
    case 'music.seek':
      return { type: 'music.seek', position: Math.max(0, num(m.position)) };
    case 'music.state?':
    case 'music.play':
    case 'music.pause':
    case 'music.next':
    case 'music.previous':
    case 'music.stop':
      return { type: m.type };
    default:
      return null;
  }
}

/** The TV's player, as far as this needs it. */
export interface TvPlayerView {
  /** The phone's uid of the current song (undefined: the TV plays a song the phone didn't give it). */
  uid: string | undefined;
  hasSong: boolean;
  playing: boolean;
  buffering: boolean;
  position: number;
  duration: number;
  last: boolean;
  repeat: 'none' | 'all' | 'single';
}

/** What the TV tells the phone about its player. */
export function tvMusicState(p: TvPlayerView): TvMusicState {
  const repeat = p.repeat === 'single' ? 'single' : 'off';
  const at = { position: Math.max(0, p.position), duration: Math.max(0, p.duration) };
  // Nothing of the phone's on the TV any more: someone started other music there with the remote.
  if (!p.hasSong || !p.uid) return { type: 'music.state', uid: null, state: 'idle', idle: 'interrupted', ...at, repeat };
  // The last song played to its end and the player stopped.
  if (!p.playing && !p.buffering && p.last && p.repeat === 'none' && p.duration > 0 && p.position >= p.duration - 1) {
    return { type: 'music.state', uid: p.uid, state: 'idle', idle: 'finished', ...at, repeat };
  }
  return { type: 'music.state', uid: p.uid, state: p.buffering ? 'buffering' : p.playing ? 'playing' : 'paused', ...at, repeat };
}

/** A report from the TV, checked; null for anything else. */
export function readTvMusicState(m: Record<string, unknown>): TvMusicState | null {
  if (m.type !== 'music.state') return null;
  const state = m.state === 'playing' || m.state === 'paused' || m.state === 'buffering' || m.state === 'idle' ? m.state : null;
  if (!state) return null;
  const idle = m.idle === 'finished' || m.idle === 'error' || m.idle === 'interrupted' ? m.idle : undefined;
  return { type: 'music.state', uid: typeof m.uid === 'string' && m.uid ? m.uid : null, state, idle, position: Math.max(0, num(m.position)), duration: Math.max(0, num(m.duration)), repeat: m.repeat === 'single' ? 'single' : 'off' };
}

/** A song the phone gave the TV: the pretend receiver item id it is known by, and its customData as loaded. */
export interface GivenSong {
  itemId: number;
  uid: string;
  customData: Record<string, unknown>;
}

/**
 * The TV's report as the Cast status musicCast.ts follows: the current song's customData (so it is
 * recognised as ours), a receiver item id for it, and the queue the phone gave. A song the phone never
 * gave, or none, reads as "something else is on the TV" (customData of another kind).
 */
export function statusFromTv(s: TvMusicState, given: GivenSong[]): CastStatus {
  const cur = s.uid ? given.find((g) => g.uid === s.uid) : undefined;
  return {
    playerState: s.state,
    idleReason: s.state === 'idle' ? (s.idle ?? 'interrupted') : null,
    customData: cur ? cur.customData : { kind: 'other' },
    currentItemId: cur?.itemId,
    queueItems: given.map((g) => ({ itemId: g.itemId, customData: g.customData })),
    repeatMode: s.repeat === 'single' ? 'single' : 'off',
  };
}

/** How long before a music queue a cast video may have arrived and still be the reason the TV was connected. */
export const VIDEO_FIRST_MS = 3000;

/**
 * The TV app got a music queue from the phone and has looked its songs up: does a cast video win?
 * A phone that connects from its video player's picker could send its (paused) music queue as well as the
 * video, a fraction of a second apart; the queue's songs take a moment to look up, so it finished after
 * the video had opened and put Now Playing over it (owner's Shield, 2026-12-27: an episode's sound under
 * a song's screen). A video that arrived while the queue was being looked up, or just before it, wins.
 * A video cast long before is not in the way: the person chose music after it.
 */
export function musicYieldsToVideo(o: { musicAt: number; videoAt: number | null }): boolean {
  return o.videoAt !== null && o.videoAt >= o.musicAt - VIDEO_FIRST_MS;
}
