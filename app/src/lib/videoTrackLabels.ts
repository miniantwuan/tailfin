// Names for audio and subtitle tracks in Subtitles & audio, shared by the phone's sheet
// (components/VideoTracksSheet.tsx) and the TV app (tv/lib/trackLabels.ts re-exports these).
import { normalizeLanguage, type SubtitleTrack, type VideoTrack } from './jellyfin';

const LANGUAGES: Record<string, string> = {
  en: 'English', ja: 'Japanese', es: 'Spanish', fr: 'French', de: 'German', it: 'Italian', pt: 'Portuguese',
  ko: 'Korean', zh: 'Chinese', ru: 'Russian', nl: 'Dutch', sv: 'Swedish', pl: 'Polish', ar: 'Arabic', hi: 'Hindi',
};
/** "Japanese"; any other language by the device's own name for it; undefined when unknown. */
export function languageName(code?: string) {
  const c = normalizeLanguage(code);
  if (!c) return undefined;
  if (LANGUAGES[c]) return LANGUAGES[c];
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(c) ?? undefined;
  } catch {
    return undefined;
  }
}

/** "Japanese · 5.1"; "Audio 2" when the language isn't known. Never the server's own track name. */
export function audioLabel(t: VideoTrack, position: number) {
  const lang = languageName(t.language);
  return [lang ?? `Audio ${position + 1}`, t.channelLayout].filter(Boolean).join(' · ');
}

/** "English", "English · SDH", "English · Signs & songs", "English · Picture" (image-based). */
export function subtitleLabel(t: SubtitleTrack) {
  const lang = languageName(t.language) ?? 'Unknown language';
  // Image-based formats (PGS, DVD/DVB subtitles) read "Picture", whether or not this device draws them.
  const picture = t.needsBurnIn || /pgs|dvd|dvb|vobsub/i.test(t.codec ?? '');
  const kind = t.kind === 'signs' ? 'Signs & songs' : t.kind === 'sdh' ? 'SDH' : picture ? 'Picture' : undefined;
  return [lang, kind].filter(Boolean).join(' · ');
}

/** Tracks that would read the same get a number ("English 2"), in the order Jellyfin lists them. */
export function numbered<T>(tracks: T[], label: (t: T, i: number) => string) {
  const labels = tracks.map(label);
  const seen = new Map<string, number>();
  return labels.map((l) => {
    const n = (seen.get(l) ?? 0) + 1;
    seen.set(l, n);
    return n > 1 ? `${l} ${n}` : l;
  });
}

/** The note on a picture subtitle that has to be burned in. */
export const BURN_IN_NOTE = 'Re-encodes the video · slower to start';
