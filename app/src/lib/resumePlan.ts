// Resume listening, the rules (no phone APIs here, so they can be unit tested: test/resumePlan.test.mjs).
// The saving, restoring and syncing that uses them is in resume.ts; the plan is docs/cards/f1-resume-listening.md.
import type { RepeatMode, Track } from './player';

/** Songs kept before the current one, and after it. A longer queue is saved as this window around it. */
export const KEEP_BEFORE = 50;
export const KEEP_AFTER = 500;
/** While playing, the moment is saved this often (so closing the app loses at most this much). */
export const SAVE_EVERY_S = 20;
/** When the current song is this close to the end of the saved window, the queue is saved again. */
const REWINDOW_WITHIN = 5;

/** One saved queue slot: the song, whether it was added with "Add to queue", and why the DJ picked it. */
export interface SavedEntry {
  id: string;
  queued?: true;
  why?: string;
}

/** The spot as the Twuanflix server keeps it (PUT /api/listening): song ids only. */
export interface SavedSpot {
  queueId: string;
  queue: SavedEntry[];
  /** The order before shuffle, as places in `queue`. */
  order?: number[];
  index: number;
  position: number;
  source: string | null;
  shuffle: boolean;
  repeat: RepeatMode;
  djAfter?: string;
}

/** A saved song on this phone: the whole song, so it shows at once and plays offline if downloaded. */
export type LocalTrack = Track & { queued?: true; why?: string };

/** The queue as this phone keeps it (changes only when the queue does). */
export interface LocalQueue {
  v: 1;
  userId: string;
  queueId: string;
  tracks: LocalTrack[];
  order?: number[];
  source: string | null;
  shuffle: boolean;
  repeat: RepeatMode;
  djAfter?: string;
}

/** The moment as this phone keeps it (changes often, so it's a file of its own). */
export interface LocalMoment {
  queueId: string;
  index: number;
  position: number;
  /** The server's savedAt for the last save of ours it accepted (null: it never has). */
  serverSavedAt: number | null;
  /** This phone has changes the server hasn't heard yet. */
  unsynced: boolean;
}

/** What the player holds, as far as saving cares. */
export interface Playing {
  queue: readonly (Track & { uid: string; queued?: boolean })[];
  index: number;
  position: number;
  playing: boolean;
  shuffle: boolean;
  repeat: RepeatMode;
  source: string | null;
  unshuffledOrder: readonly string[];
}

/** The part of the queue that is saved: [start, end). */
export function windowOf(length: number, index: number): { start: number; end: number } {
  return { start: Math.max(0, index - KEEP_BEFORE), end: Math.min(length, index + 1 + KEEP_AFTER) };
}

/** The queue to save, cut to its window. `why`: the DJ's reason for a song, if any. */
export function snapshot(
  s: Playing,
  userId: string,
  queueId: string,
  why: (trackId: string) => string | undefined,
  djAfter?: string,
): { queue: LocalQueue; start: number; index: number } | null {
  if (!s.queue[s.index]) return null;
  const { start, end } = windowOf(s.queue.length, s.index);
  const kept = s.queue.slice(start, end);
  const place = new Map(kept.map((e, i) => [e.uid, i]));
  const order = s.shuffle ? s.unshuffledOrder.flatMap((uid) => (place.has(uid) ? [place.get(uid)!] : [])) : undefined;
  const tracks = kept.map(({ uid: _uid, queued, ...t }) => {
    const { playSessionId: _p, ...track } = t as typeof t & { playSessionId?: string };
    const reason = why(track.id);
    return { ...track, ...(queued ? { queued: true as const } : {}), ...(reason ? { why: reason } : {}) };
  });
  return {
    queue: { v: 1, userId, queueId, tracks, ...(order ? { order } : {}), source: s.source, shuffle: s.shuffle, repeat: s.repeat, ...(djAfter ? { djAfter } : {}) },
    start,
    index: s.index - start,
  };
}

/** The server's form of a saved queue and moment: ids only. */
export function toSaved(q: LocalQueue, index: number, position: number): SavedSpot {
  return {
    queueId: q.queueId,
    queue: q.tracks.map((t) => ({ id: t.id, ...(t.queued ? { queued: true as const } : {}), ...(t.why ? { why: t.why.slice(0, 200) } : {}) })),
    ...(q.order ? { order: q.order } : {}),
    index,
    position: Math.max(0, Math.round(position * 10) / 10),
    source: q.source,
    shuffle: q.shuffle,
    repeat: q.repeat,
    ...(q.djAfter ? { djAfter: q.djAfter } : {}),
  };
}

const norm = (id: string) => id.replace(/-/g, '').toLowerCase();

/**
 * A saved queue with the songs the library has now. Songs that are gone drop out; if the current one is
 * gone, the next one that's still there is current, from its start (the last one, if none follows).
 * `found` may cover only part of the queue (`checked` ids were looked up; the rest are kept as saved).
 * Null when nothing is left.
 */
export function rebuild(
  saved: { tracks: readonly (SavedEntry | LocalTrack)[]; order?: readonly number[]; index: number; position: number },
  found: ReadonlyMap<string, Track>,
  checked?: ReadonlySet<string>,
): { tracks: LocalTrack[]; order?: number[]; index: number; position: number; dropped: number } | null {
  const newPlace: number[] = [];
  const tracks: LocalTrack[] = [];
  saved.tracks.forEach((e, i) => {
    const id = norm(e.id);
    const fresh = found.get(id);
    const asSaved = 'name' in e && (!checked || !checked.has(id)) ? e : undefined;
    const t = fresh ?? asSaved;
    if (!t) return void (newPlace[i] = -1);
    newPlace[i] = tracks.length;
    tracks.push({ ...t, ...(e.queued ? { queued: true as const } : {}), ...(e.why ? { why: e.why } : {}) });
  });
  if (!tracks.length) return null;
  let index = newPlace[saved.index] ?? -1;
  let position = saved.position;
  if (index < 0) {
    position = 0;
    const next = newPlace.slice(saved.index + 1).find((p) => p >= 0);
    index = next ?? tracks.length - 1;
  }
  const order = saved.order?.flatMap((i) => ((newPlace[i] ?? -1) >= 0 ? [newPlace[i]] : []));
  return { tracks, ...(order ? { order } : {}), index, position, dropped: saved.tracks.length - tracks.length };
}

/** What was saved last, to tell what the next save needs. */
export interface SavedMark {
  queue: unknown;
  shuffle: boolean;
  repeat: RepeatMode;
  source: string | null;
  /** The saved window's place in the live queue. */
  start: number;
  count: number;
  index: number;
  position: number;
  playing: boolean;
}

/**
 * What to save after a player change: 'queue' (everything, under a new queue id), 'moment' (the song and
 * the second only), or nothing. `mark` is what was saved (or restored) last.
 */
export function saveNeeded(mark: SavedMark | null, s: Playing): 'queue' | 'moment' | null {
  if (!s.queue[s.index]) return null;
  if (!mark || mark.queue !== s.queue || mark.shuffle !== s.shuffle || mark.repeat !== s.repeat || mark.source !== s.source) return 'queue';
  // The current song has left the saved window, or nears its end while the real queue goes on.
  const end = mark.start + mark.count;
  if (s.index < mark.start || s.index >= end) return 'queue';
  if (end < s.queue.length && s.index >= end - REWINDOW_WITHIN) return 'queue';
  if (s.index !== mark.index) return 'moment';
  if (mark.playing && !s.playing) return 'moment';
  const moved = Math.abs(s.position - mark.position);
  if (s.playing ? moved >= SAVE_EVERY_S : moved >= 1) return 'moment';
  return null;
}

/**
 * At app start, with this phone's saved spot and the server's: which one to show.
 * - This phone has changes the server never got: this phone's (and it is sent again).
 * - The server's is newer than the last save of ours it accepted: the server's (another device carried on).
 * - Otherwise this phone's.
 */
export function choose(
  local: { queueId: string; moment: LocalMoment } | null,
  server: { queueId: string; savedAt: number } | null,
): 'local' | 'server' | 'server-moment' | 'none' {
  if (!local) return server ? 'server' : 'none';
  if (!server || local.moment.unsynced) return 'local';
  if (server.savedAt <= (local.moment.serverSavedAt ?? 0)) return 'local';
  return server.queueId === local.queueId ? 'server-moment' : 'server';
}
