// Audio and subtitle choices remembered per show (and per movie), on this phone: pick Japanese audio
// with English subtitles once and the next episode starts that way (DESIGN.md Watch › Player).
import { loadJson, saveJson } from './storage';

export interface TrackPref {
  audioLanguage?: string;
  /** 'off' = no subtitles. */
  subtitleLanguage?: string | 'off';
  /** Full subtitles, "signs & songs" only, or SDH (for the hard of hearing). */
  subtitleKind?: 'full' | 'signs' | 'sdh';
}

const KEY = 'twuanflix.trackPrefs';
const MAX = 300;
let prefs: Record<string, TrackPref & { at: number }> | null = null;

async function all() {
  prefs ??= (await loadJson<Record<string, TrackPref & { at: number }>>(KEY)) ?? {};
  return prefs;
}

/** The remembered choice for a show (its series id) or a movie (its id). */
export async function getTrackPref(key: string): Promise<TrackPref | undefined> {
  return (await all())[key];
}

export async function setTrackPref(key: string, pref: TrackPref) {
  const p = await all();
  p[key] = { ...p[key], ...pref, at: Date.now() };
  // Keep the most recent few hundred.
  const keys = Object.keys(p).sort((a, b) => p[b].at - p[a].at);
  for (const k of keys.slice(MAX)) delete p[k];
  await saveJson(KEY, p);
}
