// What the player does when a song won't load or its stream breaks (no phone APIs here, so it can be
// unit tested: test/playFailures.test.mjs). player.ts acts on the answer.
//
// - The person isn't trying to play (it's paused): nothing; the next Play tries again.
// - First failure of a song: try it once more (a dropped connection often comes straight back).
// - Second failure: skip to the next song and say which one was skipped.
// - Nothing after it, or several songs in a row have failed (the server or the connection is down, not
//   one bad file): stop and tell the person, so the phone never sits silent with no explanation and never
//   races through the whole queue.

/** Songs in a row that may fail before the player stops trying. */
export const STOP_AFTER_FAILED_SONGS = 3;
/** The same failure reported again within this long is one failure (the player can report it twice). */
const SAME_FAILURE_MS = 800;

export type FailureAction = 'wait' | 'ignore' | 'retry' | 'skip' | 'stop';

export class PlayFailures {
  private counts = new Map<string, number>();
  private inARow = 0;
  private last: { uid: string; at: number } | null = null;

  /**
   * A song failed. `wanted`: the person is trying to play (they pressed play, or it was playing).
   * `hasNext`: there is another song to move on to.
   */
  failed(uid: string, wanted: boolean, hasNext: boolean, now: number): FailureAction {
    if (this.last && this.last.uid === uid && now - this.last.at < SAME_FAILURE_MS) return 'ignore';
    this.last = { uid, at: now };
    const count = (this.counts.get(uid) ?? 0) + 1;
    this.counts.set(uid, count);
    if (!wanted) return 'wait';
    if (count === 1) return 'retry';
    this.inARow++;
    if (!hasNext || this.inARow >= STOP_AFTER_FAILED_SONGS) {
      // The next Play starts fresh: each song gets its retry again.
      this.reset();
      return 'stop';
    }
    return 'skip';
  }

  /** A song is really playing: whatever failed before it wasn't the connection. */
  playedFine() {
    this.inARow = 0;
  }

  /** A new queue, or stopped. */
  reset() {
    this.counts.clear();
    this.inARow = 0;
    this.last = null;
  }
}
