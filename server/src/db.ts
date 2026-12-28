import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

mkdirSync(config.dataDir, { recursive: true });
export const db = new DatabaseSync(join(config.dataDir, 'twuanflix.db'));

db.exec(`
  PRAGMA journal_mode = WAL;

  CREATE TABLE IF NOT EXISTS music_requests (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    kind             TEXT NOT NULL CHECK (kind IN ('artist', 'album')),
    foreign_id       TEXT NOT NULL,
    title            TEXT NOT NULL,
    artist_name      TEXT NOT NULL,
    image_url        TEXT,
    user_id          TEXT NOT NULL,
    user_name        TEXT NOT NULL,
    -- pending -> approved -> (searching | partial | available), or declined / failed
    status           TEXT NOT NULL DEFAULT 'pending',
    error            TEXT,
    decided_by       TEXT,
    created_at       TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS music_requests_user ON music_requests (user_id);
  CREATE INDEX IF NOT EXISTS music_requests_status ON music_requests (status);

  -- Invite links: single use, expire if unused. Settings are copied onto the account when used.
  CREATE TABLE IF NOT EXISTS invites (
    code               TEXT PRIMARY KEY,           -- random, unguessable
    note               TEXT,                       -- who it's for, e.g. "Aunt Sue"
    created_by         TEXT NOT NULL,
    created_at         TEXT NOT NULL DEFAULT (datetime('now')),
    link_expires_at    TEXT NOT NULL,
    library_ids        TEXT NOT NULL,              -- JSON array of Jellyfin library ids
    account_days       INTEGER,                    -- account expires this many days after sign-up; null = never
    music_weekly_limit INTEGER,                    -- albums per 7 days; null = no limit
    movie_limit        INTEGER, movie_days INTEGER,
    tv_limit           INTEGER, tv_days    INTEGER,
    used_at            TEXT,
    used_by_user_id    TEXT,
    used_by_name       TEXT,
    revoked_at         TEXT
  );

  -- Accounts made through an invite (or limits set later by an admin).
  CREATE TABLE IF NOT EXISTS accounts (
    user_id            TEXT PRIMARY KEY,           -- Jellyfin id, lowercase, no dashes
    name               TEXT NOT NULL,
    invite_code        TEXT,
    created_at         TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at         TEXT,                       -- null = never
    disabled_at        TEXT,                       -- set when expiry disabled the account
    music_weekly_limit INTEGER,
    seerr_user_id      INTEGER
  );

  -- Last.fm "similar artists", cached for a month (they change slowly).
  CREATE TABLE IF NOT EXISTS lastfm_similar (
    artist_key  TEXT PRIMARY KEY,
    json        TEXT NOT NULL,
    fetched_at  INTEGER NOT NULL
  );

  -- Genres looked up online for artists whose albums carry none (MusicBrainz, Last.fm), by source and id.
  CREATE TABLE IF NOT EXISTS genre_lookups (
    key         TEXT PRIMARY KEY,
    json        TEXT NOT NULL,
    fetched_at  INTEGER NOT NULL
  );

  -- Shows each user removed from Next up (Jellyfin has no way to do that). Hidden while Next up
  -- still points at the same episode; once they watch on, a newer episode shows and it's back.
  CREATE TABLE IF NOT EXISTS next_up_hidden (
    user_id     TEXT NOT NULL,
    series_id   TEXT NOT NULL,
    episode_id  TEXT NOT NULL,
    hidden_at   TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, series_id)
  );

  -- Each user's mixes for the day, so they stay the same all day and load instantly.
  CREATE TABLE IF NOT EXISTS daily_mixes (
    user_id     TEXT NOT NULL,
    day         TEXT NOT NULL,
    json        TEXT NOT NULL,
    PRIMARY KEY (user_id, day)
  );

  -- One row per distinct app error, so repeats land on the same GitHub issue.
  CREATE TABLE IF NOT EXISTS error_reports (
    fingerprint        TEXT PRIMARY KEY,
    issue_number       INTEGER,
    title              TEXT NOT NULL,
    count              INTEGER NOT NULL DEFAULT 1,
    devices            TEXT NOT NULL DEFAULT '[]', -- anonymous device ids seen (JSON, capped)
    first_seen         TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen          TEXT NOT NULL DEFAULT (datetime('now')),
    last_commented_at  TEXT
  );

  -- How each song sounds (from tools/beets/analyze.py), matched to Jellyfin by tags.
  CREATE TABLE IF NOT EXISTS song_sound (
    path        TEXT PRIMARY KEY,   -- relative to the music folder
    key         TEXT NOT NULL,      -- album artist | album | title (normalised)
    loose_key   TEXT NOT NULL,      -- artist | title
    json        TEXT NOT NULL,
    updated_at  TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS song_sound_key ON song_sound (key);

  -- Your music taste: each person's More / Dislike choices (Normal = no row). Private to that person.
  -- key: family = genres.ts family key; artist = artistKey(name) (the DJ's match key); song = the
  -- Jellyfin id (lowercase, no dashes). Rows whose artist or song has left the library stay, hidden,
  -- and come back if it returns (artists re-found by mbid, songs by recording id or tag key).
  CREATE TABLE IF NOT EXISTS taste_choices (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id       TEXT NOT NULL,                -- Jellyfin id, lowercase, no dashes
    kind          TEXT NOT NULL CHECK (kind IN ('family', 'artist', 'song')),
    key           TEXT NOT NULL,
    value         TEXT NOT NULL CHECK (value IN ('more', 'less', 'dislike')),
    name          TEXT NOT NULL,                -- display: family, artist or song title
    artist_name   TEXT,                         -- songs: the main artist, for display
    mbid          TEXT,                         -- artists: MusicBrainz artist id
    jellyfin_id   TEXT,                         -- artists and songs: normalised Jellyfin id
    mb_recording  TEXT,                         -- songs: MusicBrainz recording id (MUSICBRAINZ_TRACKID)
    tag_key       TEXT,                         -- songs: album artist|album|disc|track|title (normalised)
    changed_at    TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (user_id, kind, key)
  );

  -- Per person: when they first saw Your music taste (the first DJ tap opens it once), and the DJ card's
  -- Familiar / Mixed / Discover and Any / Chill / Upbeat.
  CREATE TABLE IF NOT EXISTS taste_settings (
    user_id     TEXT PRIMARY KEY,
    seen_at     TEXT,
    dj_mode     TEXT NOT NULL DEFAULT 'mixed' CHECK (dj_mode IN ('familiar', 'mixed', 'discover')),
    dj_mood     TEXT NOT NULL DEFAULT 'any' CHECK (dj_mood IN ('any', 'chill', 'upbeat')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- What the DJ played each person in the last week (kept across restarts and updates).
  CREATE TABLE IF NOT EXISTS dj_history (
    user_id     TEXT NOT NULL,
    track_id    TEXT NOT NULL,                  -- normalised Jellyfin id
    artist_key  TEXT NOT NULL,
    played_at   INTEGER NOT NULL,               -- ms since 1970
    PRIMARY KEY (user_id, track_id)
  );
  CREATE INDEX IF NOT EXISTS dj_history_user_time ON dj_history (user_id, played_at);

  -- Resume listening: each person's last listening spot (queue, song, moment), one row per person, so
  -- the app can pick up where they left off on any of their devices. Private to that person. The queue
  -- is song ids only; the app asks Jellyfin for the songs again, so ones that left the library drop out.
  CREATE TABLE IF NOT EXISTS listening_state (
    user_id      TEXT PRIMARY KEY,               -- Jellyfin id, lowercase, no dashes
    queue_id     TEXT NOT NULL,                  -- changes whenever the queue itself is saved again
    device_id    TEXT NOT NULL,                  -- the device that saved last
    device_name  TEXT NOT NULL,
    queue_json   TEXT NOT NULL,                  -- { queue, order?, source, shuffle, repeat, djAfter? }
    idx          INTEGER NOT NULL,               -- the current song's place in the queue
    position     REAL NOT NULL,                  -- seconds into it
    saved_at     INTEGER NOT NULL                -- ms since 1970, the server's clock; always goes up
  );

  -- Small named values the server keeps between restarts (e.g. the librarian's GitHub issue number).
  CREATE TABLE IF NOT EXISTS kv (
    key    TEXT PRIMARY KEY,
    value  TEXT NOT NULL
  );
`);

// Albums a request adds, for the weekly music limit ("Request every album" counts each album).
try {
  db.exec('ALTER TABLE music_requests ADD COLUMN album_count INTEGER NOT NULL DEFAULT 1');
} catch {
  // already there
}
// An invite whose sign-up failed half-way and left a Jellyfin account to clean up (shown to admins).
try {
  db.exec('ALTER TABLE invites ADD COLUMN problem TEXT');
} catch {
  // already there
}
// Why an invited account isn't linked to Jellyseerr yet (shown to admins; retried automatically).
try {
  db.exec('ALTER TABLE accounts ADD COLUMN seerr_warning TEXT');
} catch {
  // already there
}

// Your music taste gained "Less" (2026-12-15). SQLite can't change a CHECK, so a table made before
// then is rebuilt once with the same rows.
{
  const t = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'taste_choices'").get() as { sql: string } | undefined;
  if (t && !t.sql.includes("'less'")) {
    db.exec('BEGIN');
    try {
      db.exec(`
        ALTER TABLE taste_choices RENAME TO taste_choices_old;
        ${t.sql.replace(/CREATE TABLE "?taste_choices_old"?|CREATE TABLE "?taste_choices"?/, 'CREATE TABLE taste_choices').replace("IN ('more', 'dislike')", "IN ('more', 'less', 'dislike')")};
        INSERT INTO taste_choices SELECT * FROM taste_choices_old;
        DROP TABLE taste_choices_old;
      `);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}
// The "Other" genre family isn't choosable any more (it always behaves as Normal): forget old choices.
db.exec("DELETE FROM taste_choices WHERE kind = 'family' AND key = 'other'");

// "Report a problem" on one song, episode or movie (routes/problems.ts). Read on the admin pages.
// redownload = the person asked for a new copy; a mark for the admin, nothing acts on it.
db.exec(`
  CREATE TABLE IF NOT EXISTS problem_reports (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     TEXT NOT NULL,              -- Jellyfin id, lowercase, no dashes
    user_name   TEXT NOT NULL,
    item_type   TEXT NOT NULL CHECK (item_type IN ('song', 'episode', 'movie')),
    item_id     TEXT NOT NULL,              -- Jellyfin id, lowercase, no dashes
    title       TEXT NOT NULL,
    by_line     TEXT,                       -- song: artist; episode: show
    detail      TEXT,                       -- song: album; episode: "S2 · E3"; movie: year
    parent_id   TEXT,                       -- song: album id; episode: show id
    problem     TEXT NOT NULL,
    note        TEXT NOT NULL DEFAULT '',
    redownload  INTEGER NOT NULL DEFAULT 0,
    position    INTEGER,                    -- seconds in, when it was playing
    device      TEXT,                       -- JSON: model, os, app version
    status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'dismissed')),
    decided_by  TEXT,
    decided_at  TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS problem_reports_status ON problem_reports (status);
  CREATE INDEX IF NOT EXISTS problem_reports_user_item ON problem_reports (user_id, item_id);
`);

export interface MusicRequestRow {
  id: number;
  kind: 'artist' | 'album';
  foreign_id: string;
  title: string;
  artist_name: string;
  image_url: string | null;
  user_id: string;
  user_name: string;
  status: string;
  error: string | null;
  decided_by: string | null;
  created_at: string;
  updated_at: string;
}

export const toApi = (r: MusicRequestRow) => ({
  id: r.id,
  kind: r.kind,
  foreignId: r.foreign_id,
  title: r.title,
  artistName: r.artist_name,
  imageUrl: r.image_url ?? undefined,
  requestedBy: r.user_name,
  status: r.status,
  error: r.error ?? undefined,
  createdAt: r.created_at,
});
