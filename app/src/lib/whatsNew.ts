// "What's new" after an update (roadmap 1.7, DESIGN.md §2 "What's new"): the notes for each version and the
// rule for when to show them. No React Native imports, so `npm test` can run it.

/**
 * What changed, by app version: at most five short lines each, in the app's copy voice (DESIGN.md §5).
 * A version with no entry shows nothing. Add the new version's lines when the number changes
 * (`node tools/set-version.mjs`).
 */
export const WHATS_NEW: Record<string, string[]> = {
  '1.0.0': [
    'Play on TV opens the Tailfin TV app when your TV has it, for video and music.',
    'Keep music playing: when an album, playlist or song ends, similar songs play next. Turn it off in Settings.',
    'Report a problem with a song, episode or movie from its menu, and ask for a new copy.',
    'Settings is one short list: Playback, Downloads, TVs and people, Server and Help.',
    'Continue watching and Next up are one row on Home. Hold a tile to hide the next episode.',
  ],
  '0.9.0': [
    'Tap your picture at the top left for Your recap, Your music taste, Requests and Settings.',
    'In Your music taste, choose More, Less or Dislike for any artist or genre to steer the DJ.',
    'Send feedback from Settings when something’s wrong or you have an idea.',
  ],
};

export function notesFor(version: string): string[] | null {
  const notes = WHATS_NEW[version];
  return notes && notes.length > 0 ? notes : null;
}

export type WhatsNewPlan = 'show' | 'remember' | 'nothing';

/**
 * What to do when the app opens.
 * - `lastSeen`: the version this phone last showed or remembered; null when it never has.
 * - `signedInAtStart`: someone was already signed in when the app opened. With no `lastSeen`, that tells an
 *   update from a build older than this feature (show) from a fresh install (never show on first launch).
 * `remember` saves the version without showing anything.
 */
export function whatsNewPlan(lastSeen: string | null, current: string, signedInAtStart: boolean): WhatsNewPlan {
  if (lastSeen === current) return 'nothing';
  if (!notesFor(current)) return 'remember';
  if (lastSeen === null && !signedInAtStart) return 'remember';
  return 'show';
}
