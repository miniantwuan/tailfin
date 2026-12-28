// When radio carries on by itself, and when "Start radio" leaves the playing song alone. Kept apart
// from radio.ts (which needs the player and the router) so the rules can be tested on their own.
//
// Owner, 2026-12-26: a one-song album ended in silence, and Start radio on the song that was playing
// started it again from the beginning.

export interface QueueView {
  /** Song ids in queue order. */
  ids: string[];
  /** Queue slot ids, same order. */
  uids: string[];
  index: number;
  playing: boolean;
  position: number;
  duration: number;
  repeat: 'none' | 'all' | 'single';
  source: string | null;
  /** The player's own word that the queue has played to its end (player.ended()). */
  ended?: boolean;
}

const idKey = (id: string) => id.replace(/-/g, '').toLowerCase();

/**
 * The queue slot to continue from with radio, or null: the last song of a queue is playing, repeat is
 * off, and it isn't the DJ (which tops itself up). Asked once per slot (`triedUid`), and only while
 * the song plays, so a queue brought back from last time fetches nothing until it is used. Never for
 * the slot the person cleared Up next behind (`endsAfterUid`): they asked the music to end there.
 * `off`: Settings › Playback › Keep music playing is switched off.
 */
export function continueFrom(q: QueueView, opts: { djSource: string; triedUid: string | null; dormant: boolean; endsAfterUid?: string | null; off?: boolean }): string | null {
  if (opts.off || !q.ids.length || opts.dormant || !q.playing || q.repeat !== 'none' || q.source === opts.djSource) return null;
  if (q.index !== q.ids.length - 1) return null;
  const uid = q.uids[q.index];
  return uid && uid !== opts.triedUid && uid !== opts.endsAfterUid ? uid : null;
}

/**
 * The song has played to its end and stopped there (the end of a queue): the player says so (`ended`;
 * an iPhone's clock is back at 0:00 by then), or the clock stands at the song's end.
 */
export const endedAtLast = (q: Pick<QueueView, 'playing' | 'position' | 'duration' | 'ended'>) =>
  !q.playing && (Boolean(q.ended) || (q.duration > 0 && q.position >= q.duration - 1));

/**
 * Whether a status from the phone's player is the end of the queue: its last song has just played
 * to its end with repeat off. (With repeat on, or a song still to come, the player moves on itself.)
 */
export const isQueueEnd = (status: { didJustFinish?: boolean; currentIndex: number }, queueLength: number, repeat: 'none' | 'all' | 'single') =>
  Boolean(status.didJustFinish) && repeat === 'none' && queueLength > 0 && status.currentIndex >= queueLength - 1;

/**
 * How "Start radio" on a song begins: 'carry-on' when that song is the one in the player (it keeps
 * playing where it is and radio follows; 'skip' when it has already ended, so the next song starts),
 * otherwise 'restart' (the song plays from its beginning, then radio).
 */
export function radioStart(q: QueueView, firstId: string | undefined, dormant: boolean): 'restart' | 'carry-on' | 'skip' {
  const current = q.ids[q.index];
  if (!firstId || !current || dormant || idKey(current) !== idKey(firstId)) return 'restart';
  return endedAtLast(q) ? 'skip' : 'carry-on';
}
