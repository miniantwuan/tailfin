// Online genres, for when an album's own tags can't decide (genreBook.ts says when):
// - an artist whose albums carry no genre at all (no tags in the files, or beets found none);
// - an album whose tags put it in another family than its artist's (is it really different, or a bad tag?).
// Sources: MusicBrainz's community genres (free, no key; by the artist's or release group's MusicBrainz
// id), then, for artists only, Last.fm's artist tags (only while the key can read; see lastfm.ts).
// Results are cached 30 days ("none found" too); requests keep MusicBrainz's one-per-second rule.
import { db } from './db.js';
import { requestJson, UpstreamError } from './http.js';
import { artistKey, artistTags, cachedArtistTags, lastfmUsable } from './lastfm.js';
import { MB_URL, MB_USER_AGENT, mbTurn } from './lidarr.js';

const CACHE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_TAGS = 6;
/** After a failed MusicBrainz request (down, timed out), lookups skip that id for an hour instead of waiting again. */
const RETRY_MS = 60 * 60 * 1000;
const failedAt = new Map<string, number>();
/** MusicBrainz answers 503 when it's busy or asked too fast; it's asked again after these waits before giving up. */
const BUSY_WAITS_MS = (process.env.MUSICBRAINZ_BUSY_WAITS_MS ?? '3000,10000').split(',').map(Number);
const busy = (err: unknown) => err instanceof UpstreamError && err.status === 503;
async function askMusicBrainz(path: string): Promise<any> {
  for (let i = 0; ; i++) {
    await mbTurn();
    try {
      return await requestJson<any>('MusicBrainz', `${MB_URL}/ws/2/${path}`, { headers: { 'User-Agent': MB_USER_AGENT }, timeoutMs: 10_000 });
    } catch (err) {
      if (!busy(err) || i >= BUSY_WAITS_MS.length) throw err;
      await new Promise((r) => setTimeout(r, BUSY_WAITS_MS[i]));
    }
  }
}

export const cachedLookup = <T = string>(key: string): T[] | undefined => {
  const row = db.prepare('SELECT json, fetched_at FROM genre_lookups WHERE key = ?').get(key) as { json: string; fetched_at: number } | undefined;
  return row && Date.now() - row.fetched_at < CACHE_MS ? JSON.parse(row.json) : undefined;
};
export const storeLookup = (key: string, list: unknown[]) =>
  db
    .prepare('INSERT INTO genre_lookups (key, json, fetched_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json, fetched_at = excluded.fetched_at')
    .run(key, JSON.stringify(list), Date.now());

// Failed online lookups in the server log: at most one line per service every 10 minutes, with how many
// failed since the last, so a service that's down doesn't fill the log with one line per artist.
const LOG_EVERY_MS = 10 * 60 * 1000;
const logged = new Map<string, { at: number; unlogged: number }>();
export function logLookupFailure(service: string, err: unknown) {
  const last = logged.get(service) ?? { at: 0, unlogged: 0 };
  if (Date.now() - last.at < LOG_EVERY_MS) {
    logged.set(service, { ...last, unlogged: last.unlogged + 1 });
    return;
  }
  const e = err as { message?: string; cause?: { code?: string } };
  console.warn(`${service} lookup failed: ${e?.message ?? err}${e?.cause?.code ? ` (${e.cause.code})` : ''}${last.unlogged ? `; ${last.unlogged} more since the last of these lines` : ''}`);
  logged.set(service, { at: Date.now(), unlogged: 0 });
}

type Kind = 'artist' | 'release-group';
const cacheKey = (kind: Kind, mbid: string) => `${kind === 'artist' ? 'mb' : 'mbrg'}:${mbid.toLowerCase()}`;
const inFlight = new Map<string, Promise<string[] | undefined>>();

/** MusicBrainz genres (GET /ws/2/<kind>/<mbid>?inc=genres: genres[] of { name, count }), most votes first. */
function musicBrainzGenres(kind: Kind, mbid: string): Promise<string[] | undefined> {
  const key = cacheKey(kind, mbid);
  const hit = cachedLookup(key);
  if (hit) return Promise.resolve(hit);
  if (Date.now() - (failedAt.get(key) ?? 0) < RETRY_MS) return Promise.resolve(undefined);
  let p = inFlight.get(key);
  if (!p) {
    p = (async () => {
      try {
        const res = await askMusicBrainz(`${kind}/${mbid}?inc=genres&fmt=json`);
        const tags = ((res?.genres ?? []) as any[])
          .map((g) => ({ name: String(g?.name ?? '').trim(), count: Number(g?.count) || 0 }))
          .filter((g) => g.name && g.count >= 1)
          .sort((a, b) => b.count - a.count)
          .slice(0, MAX_TAGS)
          .map((g) => g.name);
        storeLookup(key, tags);
        return tags;
      } catch (err) {
        if (err instanceof UpstreamError && (err.status === 404 || err.status === 400)) {
          storeLookup(key, []); // MusicBrainz doesn't know this id
          return [];
        }
        logLookupFailure('MusicBrainz genres', err);
        failedAt.set(key, Date.now());
        return undefined;
      }
    })().finally(() => inFlight.delete(key));
    inFlight.set(key, p);
  }
  return p;
}

/** An artist's genres already known, without asking anyone: MusicBrainz's cached answer, else Last.fm's. */
export function cachedOnlineGenres(a: { Name: string; mbid?: string }): string[] | undefined {
  const mb = a.mbid ? cachedLookup(cacheKey('artist', a.mbid)) : undefined;
  if (mb?.length) return mb;
  const lf = cachedArtistTags(a.Name);
  if (lf?.length) return lf;
  return mb ?? lf;
}

/** An artist's genres from MusicBrainz, else Last.fm (while usable); [] when neither knows. */
export async function onlineGenres(a: { Name: string; mbid?: string }): Promise<string[]> {
  const mb = a.mbid ? await musicBrainzGenres('artist', a.mbid) : undefined;
  if (mb?.length) return mb;
  if (!lastfmUsable() || !artistKey(a.Name)) return mb ?? [];
  return (await artistTags(a.Name)) ?? [];
}

/** A release group's (album's) MusicBrainz genres, if already looked up. */
export const cachedReleaseGroupGenres = (mbid: string) => cachedLookup(cacheKey('release-group', mbid));

/** A release group's (album's) MusicBrainz genres; undefined when MusicBrainz couldn't be reached. */
export const releaseGroupGenres = (mbid: string) => musicBrainzGenres('release-group', mbid);
