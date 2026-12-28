// Your music taste and the DJ's memory, stored per person (Jellyfin user id) in the Twuanflix database.
// Private: nothing here is shared with other people or written into Jellyfin.
// The rules that apply the choices are in tasteRules.ts; the page and API are in routes/taste.ts.
import { db } from './db.js';
import { DJ, type DjMode, type DjMood } from './djPlan.js';
import { artistKey, type ArtistResolver } from './names.js';
import { makeTaste, normId, type ChoiceKind, type ChoiceRow, type ChoiceValue } from './tasteRules.js';

// ---- Choices ----

export const choiceRows = (userId: string) =>
  db.prepare('SELECT * FROM taste_choices WHERE user_id = ? ORDER BY changed_at DESC, id DESC').all(userId) as unknown as ChoiceRow[];

/** A disliked song found again under a new Jellyfin id: save the id (unless another row already has it). */
function saveSongId(row: ChoiceRow, newId: string) {
  db.prepare(
    `UPDATE taste_choices SET key = ?, jellyfin_id = ?
     WHERE id = ? AND NOT EXISTS (SELECT 1 FROM taste_choices WHERE user_id = ? AND kind = 'song' AND key = ?)`,
  ).run(newId, newId, row.id, row.user_id, newId);
}

/**
 * The person's taste rules (see tasteRules.ts); songs found under new ids are saved back. `resolver`:
 * the library's artist names (names.ts), so a combined credit counts as its main artist.
 */
export const tasteFromRows = (rows: ChoiceRow[], resolver?: ArtistResolver) => makeTaste(rows, saveSongId, resolver);

export interface LibraryArtistRef {
  Id: string;
  Name: string;
  mbid?: string;
}

/**
 * Matches artist choices to the library: by name key, else by MusicBrainz id (an artist renamed in a
 * rescan), else (with `resolver`) a name that is now a collaboration or combined credit as its main
 * artist, saving the new name key, name and id. Rows found neither way stay stored but hidden ("the
 * artist left the library"; they come back if the artist does). Returns the ids of hidden rows.
 */
export function resolveArtistRows(rows: ChoiceRow[], library: Map<string, LibraryArtistRef>, resolver?: ArtistResolver): Set<number> {
  const hidden = new Set<number>();
  let byMbid: Map<string, LibraryArtistRef> | undefined;
  for (const row of rows) {
    if (row.kind !== 'artist') continue;
    const here = library.get(row.key);
    if (here) {
      const id = normId(here.Id);
      // Keep the id fresh, and learn the MusicBrainz id when it wasn't known when the choice was made.
      const mbid = row.mbid ?? here.mbid?.toLowerCase() ?? null;
      if (row.jellyfin_id !== id || row.mbid !== mbid) {
        db.prepare('UPDATE taste_choices SET jellyfin_id = ?, mbid = ? WHERE id = ?').run(id, mbid, row.id);
        Object.assign(row, { jellyfin_id: id, mbid });
      }
      continue;
    }
    byMbid ??= new Map([...library.values()].filter((a) => a.mbid).map((a) => [a.mbid!.toLowerCase(), a]));
    // Found again by MusicBrainz id (renamed), else a name that is now a collaboration or combined
    // credit ("Willie Nelson & Merle Haggard") counts as its main artist (Willie Nelson).
    const mainKey = resolver?.mainKeyOf(row.name);
    const moved = (row.mbid ? byMbid.get(row.mbid.toLowerCase()) : undefined) ?? (mainKey ? library.get(mainKey) : undefined);
    if (!moved) {
      hidden.add(row.id);
      continue;
    }
    const key = artistKey(moved.Name);
    const taken = rows.some((r) => r.kind === 'artist' && r.key === key && r.id !== row.id);
    if (taken) {
      hidden.add(row.id); // a newer choice already covers the artist's new name
      continue;
    }
    db.prepare('UPDATE taste_choices SET key = ?, name = ?, jellyfin_id = ? WHERE id = ?').run(key, moved.Name, normId(moved.Id), row.id);
    Object.assign(row, { key, name: moved.Name, jellyfin_id: normId(moved.Id) });
  }
  return hidden;
}

export interface ChoiceInput {
  kind: ChoiceKind;
  key: string;
  value: ChoiceValue | 'normal';
  name: string;
  artistName?: string;
  mbid?: string;
  jellyfinId?: string;
  recording?: string;
  tagKey?: string;
}

/**
 * Sets one choice (Normal deletes it). Replaces any row for the same family, artist (name key or
 * mbid) or song (id, recording id or tag key). Clears the person's cached mixes so they rebuild.
 */
export function putChoice(userId: string, c: ChoiceInput): ChoiceRow | null {
  db.exec('BEGIN');
  try {
    if (c.kind === 'artist') {
      db.prepare(`DELETE FROM taste_choices WHERE user_id = ? AND kind = 'artist' AND (key = ? OR (mbid IS NOT NULL AND mbid = ?))`).run(userId, c.key, c.mbid ?? null);
    } else if (c.kind === 'song') {
      db.prepare(
        `DELETE FROM taste_choices WHERE user_id = ? AND kind = 'song'
           AND (key = ? OR (mb_recording IS NOT NULL AND mb_recording = ?) OR (tag_key IS NOT NULL AND tag_key = ?))`,
      ).run(userId, c.key, c.recording ?? null, c.tagKey ?? null);
    } else {
      db.prepare(`DELETE FROM taste_choices WHERE user_id = ? AND kind = 'family' AND key = ?`).run(userId, c.key);
    }
    if (c.value !== 'normal') {
      db.prepare(
        `INSERT INTO taste_choices (user_id, kind, key, value, name, artist_name, mbid, jellyfin_id, mb_recording, tag_key, changed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
      ).run(userId, c.kind, c.key, c.value, c.name, c.artistName ?? null, c.mbid ?? null, c.jellyfinId ?? null, c.recording ?? null, c.tagKey ?? null);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  clearCachedMixes(userId);
  if (c.value === 'normal') return null;
  return db.prepare('SELECT * FROM taste_choices WHERE user_id = ? AND kind = ? AND key = ?').get(userId, c.kind, c.key) as unknown as ChoiceRow;
}

/** Start over: every choice goes back to Normal. */
export function clearChoices(userId: string) {
  db.prepare('DELETE FROM taste_choices WHERE user_id = ?').run(userId);
  clearCachedMixes(userId);
}

/** Forget today's daily mixes and Discover for this person, so the next /api/mixes rebuilds them. */
export function clearCachedMixes(userId: string) {
  db.prepare('DELETE FROM daily_mixes WHERE user_id = ?').run(userId);
}

// ---- Settings: seen flag, DJ card choices ----

export interface TasteSettings {
  seen: boolean;
  mode: DjMode;
  mood: DjMood;
}

export function tasteSettings(userId: string): TasteSettings {
  const row = db.prepare('SELECT seen_at, dj_mode, dj_mood FROM taste_settings WHERE user_id = ?').get(userId) as
    | { seen_at: string | null; dj_mode: DjMode; dj_mood: DjMood }
    | undefined;
  return { seen: Boolean(row?.seen_at), mode: row?.dj_mode ?? 'mixed', mood: row?.dj_mood ?? 'any' };
}

/** The person has seen Your music taste (the first DJ tap opens it once, across all their devices). */
export function markSeen(userId: string) {
  db.prepare(
    `INSERT INTO taste_settings (user_id, seen_at) VALUES (?, datetime('now'))
     ON CONFLICT(user_id) DO UPDATE SET seen_at = COALESCE(seen_at, excluded.seen_at), updated_at = datetime('now')`,
  ).run(userId);
}

export function setDjSettings(userId: string, s: { mode?: DjMode; mood?: DjMood }) {
  db.prepare(
    `INSERT INTO taste_settings (user_id, dj_mode, dj_mood) VALUES (?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET dj_mode = COALESCE(?, dj_mode), dj_mood = COALESCE(?, dj_mood), updated_at = datetime('now')`,
  ).run(userId, s.mode ?? 'mixed', s.mood ?? 'any', s.mode ?? null, s.mood ?? null);
  return tasteSettings(userId);
}

// ---- DJ history (a week, across restarts) ----

const historyCutoff = (now: number) => now - DJ.historyDays * 24 * 60 * 60 * 1000;

/** Songs the DJ played this person in the last week: id → when (ms). Older rows are removed. */
export function djHistory(userId: string, now = Date.now()): Map<string, number> {
  db.prepare('DELETE FROM dj_history WHERE played_at < ?').run(historyCutoff(now));
  const rows = db.prepare('SELECT track_id, played_at FROM dj_history WHERE user_id = ?').all(userId) as { track_id: string; played_at: number }[];
  return new Map(rows.map((r) => [r.track_id, r.played_at]));
}

/** The artists of about the last three sets, newest first. */
export function recentDjArtists(userId: string): string[] {
  const rows = db
    .prepare('SELECT artist_key, MAX(played_at) AS at FROM dj_history WHERE user_id = ? GROUP BY artist_key ORDER BY at DESC LIMIT ?')
    .all(userId, DJ.recentArtists) as { artist_key: string }[];
  return rows.map((r) => r.artist_key);
}

export function recordDjPlays(userId: string, songs: { id: string; artistKey: string }[], now = Date.now()) {
  const stmt = db.prepare(
    `INSERT INTO dj_history (user_id, track_id, artist_key, played_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, track_id) DO UPDATE SET artist_key = excluded.artist_key, played_at = excluded.played_at`,
  );
  db.exec('BEGIN');
  try {
    // A tiny step per song keeps the set's order, so "oldest first" is well defined within a set.
    songs.forEach((s, i) => stmt.run(userId, normId(s.id), s.artistKey, now + i));
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
