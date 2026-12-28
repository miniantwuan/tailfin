// A small WebVTT reader for the subtitles saved with a video download (Jellyfin converts every text track
// to WebVTT: SubtitleController .../Stream.vtt). Only what the overlay needs: cue times and plain text.
// Styling, positioning (cue settings), regions, STYLE and NOTE blocks are ignored; simple tags (<i>, <b>,
// <u>, <c.x>, <v Name>, <ruby>/<rt>, inline timestamps) are stripped, so every cue reads as plain lines.

export interface Cue {
  /** Seconds. */
  start: number;
  end: number;
  /** One or more lines, joined with "\n". */
  text: string;
}

/** "01:02:03.456", "02:03.456" (and the "," some converters write) → seconds; NaN when it isn't a time. */
function seconds(s: string): number {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/.exec(s.trim());
  if (!m) return NaN;
  const [, h, min, sec, ms] = m;
  return Number(h ?? 0) * 3600 + Number(min) * 60 + Number(sec) + (ms ? Number(ms.padEnd(3, '0')) / 1000 : 0);
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', lrm: '‎', rlm: '‏' };

/** Cue text without tags, ASS leftovers ("{\an8}") or entities, trimmed per line, empty lines dropped. */
function plain(lines: string[]): string {
  return lines
    .map((l) =>
      l
        .replace(/<[^>]*>/g, '')
        .replace(/\{\\[^}]*\}/g, '')
        .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e: string) => {
          if (e[0] === '#') {
            const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
            return Number.isFinite(n) ? String.fromCodePoint(n) : all;
          }
          return ENTITIES[e.toLowerCase()] ?? all;
        })
        .trim(),
    )
    .filter(Boolean)
    .join('\n');
}

/** Every cue with text, sorted by start time. Never throws: anything it can't read is skipped. */
export function parseWebVtt(source: string): Cue[] {
  const blocks = source.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split(/\n{2,}/);
  const cues: Cue[] = [];
  for (const block of blocks) {
    const lines = block.split('\n');
    // The timing line is the first or (after a cue id) the second line; header, NOTE, STYLE and REGION blocks have none.
    const at = lines.findIndex((l) => l.includes('-->'));
    if (at < 0 || at > 1) continue;
    const [from, rest = ''] = lines[at].split('-->');
    const start = seconds(from);
    const end = seconds(rest.trim().split(/\s+/)[0] ?? '');
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const text = plain(lines.slice(at + 1));
    if (text) cues.push({ start, end, text });
  }
  return cues.sort((a, b) => a.start - b.start || a.end - b.end);
}

/**
 * The text showing at `time` (overlapping cues one under the other, earliest first), or '' between cues.
 * `cues` must be sorted by start (parseWebVtt's order).
 */
export function cueTextAt(cues: Cue[], time: number): string {
  // The last cue that has started.
  let lo = 0;
  let hi = cues.length - 1;
  let last = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].start <= time) {
      last = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  const on: string[] = [];
  // Earlier cues may still be on screen (overlaps, long signs); a short look back is enough in practice.
  for (let i = last; i >= 0 && i > last - 20; i--) if (cues[i].end > time) on.unshift(cues[i].text);
  return on.join('\n');
}
