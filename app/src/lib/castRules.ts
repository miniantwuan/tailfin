// Rules for moving music to a Cast device, kept free of the player and the Cast SDK so they can be tested
// (test/castRules.test.mjs). Owner's report, 2026-12-26: casting a song in its last moments made the TV
// play it from the start while the phone sat at the end.

/** A song with this little left (seconds) is treated as over when the music moves to the TV. */
export const CAST_END_MARGIN = 3;
/** The TV's reported position may differ this much (seconds) from where a load started and still be believed at once. */
export const CAST_POSITION_SLACK = 30;
/** After the TV has played a load this long (ms), its position is believed wherever it is. */
export const CAST_POSITION_SETTLE_MS = 4_000;

/**
 * Where the TV starts when the music moves to it. A song in its last moments (or already over) isn't
 * sent with a start time at its end, which a receiver answers by playing it from the top: the next song
 * starts instead, or, with nothing after it, this one from the beginning.
 */
export function castStartAt(position: number, duration: number, hasNext: boolean): { next: boolean; startTime: number } {
  const pos = Number.isFinite(position) && position > 0 ? position : 0;
  if (duration > 0 && pos >= duration - CAST_END_MARGIN) return { next: hasNext, startTime: 0 };
  return { next: false, startTime: pos };
}

/**
 * Whether a position the TV reports is about the load we sent. Right after a load it can still be the
 * old song's, so one far from the load's start waits; but a TV that has played our load for a while and
 * still reports another place did start there, and the phone must follow it, not sit where it asked.
 */
export function trustTvPosition(reported: number, loadedAt: number, msPlaying: number): boolean {
  return Math.abs(reported - loadedAt) <= CAST_POSITION_SLACK || msPlaying >= CAST_POSITION_SETTLE_MS;
}

/** How long (ms) a TV that took a load may show no media of ours before that means it dropped it. */
export const CAST_SETTLE_MS = 8_000;

/**
 * A TV took our video and now shows nothing of ours: did it drop it? An error says so at once. Anything
 * else (idle, no media) only counts once the TV has had CAST_SETTLE_MS: the TV app answers a load before
 * its player is up, and said "idle, finished, no media" 0.2 s after taking a video it was about to play
 * (owner's Shield, 2026-12-26). A TV that never plays it is still caught by the confirm timer.
 */
export function tvDroppedLoad(error: boolean, msSinceLoad: number): boolean {
  return error || msSinceLoad >= CAST_SETTLE_MS;
}

/** How long a "the TV moved on" note from the TV app counts for the "finished" that follows it. */
export const TV_MOVED_ON_MS = 30_000;

/**
 * An episode cast to the TV has ended there ("finished"): does the phone cast the next one?
 * Yes when the person plays episodes automatically, and yes when the TV app said it moved on by itself
 * (Next episode or "Play now" pressed with the remote, or the TV's own setting): then the next episode is
 * already playing there, and the phone must follow it or its controls go away while the TV plays on
 * (owner's Shield, 2026-12-27). No next episode, nothing to move on to.
 */
export function movesOnAfterCast(o: { hasNext: boolean; autoplay: boolean; tvMovedOn: boolean }): boolean {
  return o.hasNext && (o.autoplay || o.tvMovedOn);
}

/** Whether a "video.next" note (its play session, and when it came) is about this play session and still fresh. */
export function tvMovedOnFor(note: { session: string; at: number } | null, session: string, now: number): boolean {
  return !!note && !!session && note.session === session && now - note.at >= 0 && now - note.at <= TV_MOVED_ON_MS;
}

/** How long the phone waits for the TV app's own word after the TV's status shows nothing playing. */
export const TV_WORD_WAIT_MS = 1500;

/**
 * What the TV's status means for a video of ours that was playing there.
 * - "ours": the status is about our video (same play session).
 * - "taken": something else plays there now (another phone's video, music): ours carries on on the phone.
 * - "gone": the TV is idle with no media at all. Ours ended there, but the status no longer says how. An
 *   iPhone sees this at the end of an episode in the TV app (the app's media session is gone by the time
 *   the status is read), where an Android phone still sees "idle, finished" with our video (owner's
 *   iPhone and Android phone against the same Shield, 2026-12-27). The TV app says how it ended on its
 *   own channel ("video.next" / "video.end"), so the phone gives that word TV_WORD_WAIT_MS to arrive
 *   before it takes the video back.
 */
export function tvStatusFor(ours: string, s: { playerState: string | null; playSessionId?: string }): 'ours' | 'taken' | 'gone' {
  if (s.playSessionId === ours) return 'ours';
  return !s.playSessionId && (s.playerState === 'idle' || s.playerState === null) ? 'gone' : 'taken';
}

/** The TV app's word about our video on its own channel, or null for any other message or another video's. */
export function tvWordFor(ours: string, m: Record<string, unknown>): 'next' | 'finished' | 'stopped' | 'error' | null {
  if (!ours || m.session !== ours) return null;
  if (m.type === 'video.next') return 'next';
  if (m.type !== 'video.end') return null;
  return m.reason === 'finished' || m.reason === 'stopped' || m.reason === 'error' ? m.reason : null;
}

/**
 * The TV app's answer to "video.state?": what it is playing now, for a phone that was asleep (locked, in a
 * pocket) while the TV moved on to later episodes by itself.
 * - "same": it still plays our video as our cast.
 * - follow: it plays another video that came from ours (`from` is the cast it moved on from, kept through
 *   every further episode): the phone casts that one at that moment, which makes it the phone's again
 *   without restarting or skipping anything.
 * - "none": nothing of ours plays there (stopped, or someone chose something else with the remote; a phone
 *   never takes over a video that didn't come from its own cast).
 * null: not such an answer.
 */
export function tvNowFor(
  ours: { session: string; itemId: string },
  m: Record<string, unknown>,
): 'same' | 'none' | { item: string; position: number; paused: boolean } | null {
  if (m.type !== 'video.now') return null;
  if (!ours.session) return 'none';
  if (m.session === ours.session) return 'same';
  if (typeof m.item !== 'string' || !m.item || m.from !== ours.session || m.item === ours.itemId) return 'none';
  const position = typeof m.position === 'number' && Number.isFinite(m.position) && m.position > 0 ? m.position : 0;
  return { item: m.item, position, paused: m.paused === true };
}
