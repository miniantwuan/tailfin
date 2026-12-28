// When a song counts as played, and what Jellyfin is told about it (docs/cards/music-taste-dj.md,
// "Technical findings").
//
// Jellyfin adds 1 to a song's PlayCount (and sets Played + LastPlayedDate) on every POST /Sessions/Playing,
// whatever the position (SessionManager.OnPlaybackStart, 10.9 through 12.2), and a count can't be taken
// back. So nothing is sent for a song until it has really been listened to for PLAY_AFTER_S seconds, or,
// for a song shorter than that, until it plays to its natural end. Then "start" goes out with the current
// position, "progress" as usual, and "stopped" with the song's own last position (its length if it ended).
// A song left earlier sends nothing at all.
//
// Real listening is the sum of the forward steps between position readings while playing, where a step is
// at most MAX_STEP_S seconds, or no more than the wall clock moved since the last reading (iOS can suspend
// the app while the music is on a TV, so readings can be far apart). Seeks, jumps back and anything that
// moves faster than time don't count.
//
// Pure: no React Native imports, so `node --test` runs it (app/test/playCount.test.mjs). Only erasable
// TypeScript (no enums or parameter properties), so Node's type stripping can load it as is.

/** Seconds of real listening before a song counts as played. */
export const PLAY_AFTER_S = 30;
/** The largest forward step between two readings that counts as listening (the phone reads every 0.5 s). */
export const MAX_STEP_S = 2;
/** A song whose last reading was this close to its length ended (readings come every 0.5–1 s). */
export const END_SLACK_S = 3;
/** A jump back within this long after a seek is that seek, never a repeat-one loop. */
const SEEK_SETTLE_MS = 3_000;

export type PlayEvent = 'start' | 'progress' | 'stopped';
/** Sends one report to Jellyfin (never throws; resolves when done or failed). */
export type PlaySender = (event: PlayEvent, positionSeconds: number, paused: boolean) => Promise<unknown> | void;

/**
 * One listening of one queue slot: counts the listening, and sends Jellyfin's reports once it counts.
 * Handed between the phone's player and the TV (castBridge), so phone time and TV time add up.
 */
export class SongPlay<T extends { uid: string; duration: number }> {
  readonly entry: T;
  /** Where reports go. The phone and the TV each set their own (play method differs). */
  send: PlaySender;
  /** Seconds of real listening so far, in this play. */
  listened = 0;
  /** "start" has gone out for this play (Jellyfin counted it). */
  counted = false;
  /** The song's last known position (what "stopped" reports). */
  position = 0;
  /** When "start" or "progress" last went out (ms), for the 10-second progress rhythm. */
  lastReportAt = 0;
  /** Plays of this slot that were counted (repeat one counts each full loop). */
  plays = 0;

  private ref: { pos: number; at: number } | null = null;
  private seekAt = -Infinity;
  /** "start" of the current play has gone out (progress and "stopped" wait for it). */
  private started: Promise<unknown> = Promise.resolve();
  /** "stopped" of the last play has gone out (a repeat-one loop's next "start" waits for it). */
  private stopped: Promise<unknown> = Promise.resolve();

  constructor(entry: T, send: PlaySender) {
    this.entry = entry;
    this.send = send;
  }

  get uid(): string {
    return this.entry.uid;
  }

  /** The song's length (Jellyfin's), or 0 when unknown. */
  get duration(): number {
    return this.entry.duration > 0 ? this.entry.duration : 0;
  }

  /** The last reading was at (or past) the end of the song. */
  nearEnd(): boolean {
    const d = this.duration;
    return d > 0 && this.position >= d - END_SLACK_S;
  }

  /**
   * A position reading. `playing`: the player is playing now. `repeatOne`: a jump from the end back to the
   * start is the song looping (counted as a new play), not a seek. Sends "start" when the song starts to count.
   */
  observe(pos: number, playing: boolean, now: number, repeatOne = false): void {
    if (!Number.isFinite(pos) || pos < 0) return;
    const ref = this.ref;
    this.ref = { pos, at: now };
    if (!ref) {
      this.position = pos;
      return;
    }
    const step = pos - ref.pos;
    const elapsed = Math.max(0, (now - ref.at) / 1000);
    if (step < 0) {
      // Back to the start right after the end, with repeat one and no seek: the song looped.
      if (repeatOne && this.nearEnd() && pos < END_SLACK_S && now - this.seekAt > SEEK_SETTLE_MS) {
        this.finish(true);
        this.counted = false;
        this.listened = 0;
      }
      this.position = pos;
      return;
    }
    this.position = pos;
    if (playing && step > 0 && step <= Math.max(MAX_STEP_S, elapsed + 1)) this.listened += step;
    if (!this.counted && this.listened >= PLAY_AFTER_S) this.count(pos, now);
  }

  /** A seek (or restart) to `pos`: the jump doesn't count as listening. */
  seekTo(pos: number, now: number): void {
    this.seekAt = now;
    this.position = pos;
    this.ref = { pos, at: now };
  }

  /** Time for the next "progress" (every `everyMs`, only once the song counts). */
  progressDue(now: number, everyMs = 10_000): boolean {
    return this.counted && now - this.lastReportAt > everyMs;
  }

  /** Sends "progress" at `pos` (only once the song counts; "start" goes first). */
  progress(pos: number, paused: boolean, now: number): void {
    if (!this.counted) return;
    this.lastReportAt = now;
    const send = this.send;
    void this.started.then(() => send('progress', pos, paused));
  }

  /**
   * This play is over. `natural`: the song played to its end (undefined: judged from the last reading).
   * A short song that ended counts now; a counted song gets "stopped" with its own last position, or its
   * length if it ended. Nothing at all for a song left before it counted. Returns whether "stopped" went out.
   */
  finish(natural: boolean = this.nearEnd()): boolean {
    const d = this.duration;
    if (natural && !this.counted && d < PLAY_AFTER_S) this.count(d, Date.now());
    if (!this.counted) return false;
    const at = natural && d > 0 ? d : this.position;
    const send = this.send;
    this.stopped = this.started.then(() => send('stopped', at, true)).catch(() => undefined);
    // Finished: a later reading (a late status) can't count it or stop it again.
    this.counted = false;
    this.listened = -Infinity;
    return true;
  }

  private count(pos: number, now: number): void {
    this.counted = true;
    this.plays++;
    this.lastReportAt = now;
    const send = this.send;
    this.started = this.stopped.then(() => send('start', pos, false)).catch(() => undefined);
  }
}
