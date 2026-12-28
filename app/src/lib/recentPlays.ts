// Songs this phone started recently, so shuffle can play them last (a shuffle later in the day
// shouldn't open with what you heard this morning). Kept small: the phone's secure storage holds
// about 2 KB per value, so it's the last 120 songs, by a short id, with the minute they started.
import { loadJson, saveJson } from './storage';

const KEY = 'recentPlays';
const MAX = 120;
const WINDOW_MS = 12 * 60 * 60 * 1000;

const short = (id: string) => id.replace(/-/g, '').slice(0, 10);
let plays: [string, number][] = []; // [short id, minute]
let loaded = false;

export function loadRecentPlays() {
  loadJson<[string, number][]>(KEY)
    .then((saved) => {
      if (saved) plays = [...saved, ...plays].slice(-MAX);
    })
    .finally(() => {
      loaded = true;
    });
}

export function notePlayed(id: string) {
  const minute = Math.floor(Date.now() / 60_000);
  plays = [...plays.filter(([s]) => s !== short(id)), [short(id), minute] as [string, number]].slice(-MAX);
  // Before loading finishes, saving would overwrite older plays; they're merged in when it lands.
  if (loaded) saveJson(KEY, plays).catch(() => undefined);
}

/** Ids (short form) started on this phone in the last 12 hours. */
export function recentlyPlayed(): Set<string> {
  const since = Math.floor((Date.now() - WINDOW_MS) / 60_000);
  return new Set(plays.filter(([, m]) => m >= since).map(([s]) => s));
}

export const playedRecently = (recent: Set<string>, id: string) => recent.has(short(id));
