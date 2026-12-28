// Last.fm client: "similar artists" for daily mixes and Discover, and artist tags for artists with no genre.
//
// API: https://www.last.fm/api/show/artist.getSimilar (GET ws.audioscrobbler.com/2.0/?method=artist.getsimilar
// &artist=…&api_key=…&format=json). JSON is a direct translation of the XML, so a list with one
// entry can come back as an object instead of an array, and numbers like `match` come back as strings.
// Errors are { error: <code>, message }: 6 = artist not found, 10 = bad key, 29 = rate limited.
import { APP_NAME, PROJECT_URL } from './brand.js';
import { config } from './config.js';
import { db } from './db.js';
import { requestJson, UpstreamError } from './http.js';

export interface SimilarArtist {
  name: string;
  /** 0–1, how similar Last.fm (or ListenBrainz, by rank) thinks this artist is. */
  match: number;
  /** MusicBrainz artist id, when the source gives one (ListenBrainz). */
  mbid?: string;
}

const CACHE_MS = 30 * 24 * 60 * 60 * 1000;
const GAP_MS = 250; // stay well under Last.fm's request-rate guidance
let nextSlot = 0;

async function turn() {
  const now = Date.now();
  const start = Math.max(now, nextSlot);
  nextSlot = start + GAP_MS;
  if (start > now) await new Promise((r) => setTimeout(r, start - now));
}


// Since 2026-12-01 Last.fm answers every read with error 33 "Pro Required" unless the key's owner pays
// for Pro. Then Last.fm is left alone for PRO_PAUSE_MS (kept in kv across restarts), so sets don't wait
// on a request that can't work; mixes and the DJ fall back to genres.
const PRO_PAUSE_MS = 12 * 60 * 60 * 1000;
const PRO_KEY = 'lastfm_pro_required_until';
let pausedUntil: number | undefined;
const proPaused = () => {
  if (pausedUntil === undefined) {
    const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(PRO_KEY) as { value: string } | undefined;
    pausedUntil = row ? Number(row.value) || 0 : 0;
  }
  return Date.now() < pausedUntil;
};
const pausePro = () => {
  pausedUntil = Date.now() + PRO_PAUSE_MS;
  db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(PRO_KEY, String(pausedUntil));
};
/** Whether Last.fm can be asked now (a key is set and it isn't refusing reads for want of Pro). */
export const lastfmUsable = () => Boolean(config.lastfmApiKey) && !proPaused();

/** One Last.fm read: the JSON, or undefined when Last.fm can't be used now (no key, Pro Required). */
async function ask(params: Record<string, string>): Promise<any | undefined> {
  if (!lastfmUsable()) return undefined;
  await turn();
  const qs = new URLSearchParams({ ...params, api_key: config.lastfmApiKey!, format: 'json' });
  let res: any;
  try {
    res = await requestJson<any>('Last.fm', `${config.lastfmUrl}/?${qs}`, {
      headers: { 'User-Agent': `${APP_NAME}/0.1 ( ${PROJECT_URL} )` },
    });
  } catch (err) {
    // The live service refuses with HTTP 403 and { error: 33, message: "Pro Required - ..." } (2026-12-18).
    if (!(err instanceof UpstreamError && err.status === 403 && /pro required/i.test(err.message))) throw err;
    res = { error: 33 };
  }
  if (res?.error && (Number(res.error) === 33 || /pro required/i.test(String(res.message ?? '')))) {
    pausePro();
    return undefined;
  }
  return res;
}

import { artistKey } from './names.js';
export { artistKey };

const asArray = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

/**
 * Artists Last.fm considers similar, best first. Cached for 30 days (including "none found").
 * Returns [] when Last.fm isn't configured or fails, so mixes fall back to genres.
 */
export async function similarArtists(name: string): Promise<SimilarArtist[]> {
  if (!config.lastfmApiKey) return [];
  const key = artistKey(name);
  if (!key) return [];
  const row = db.prepare('SELECT json, fetched_at FROM lastfm_similar WHERE artist_key = ?').get(key) as
    | { json: string; fetched_at: number }
    | undefined;
  if (row && Date.now() - row.fetched_at < CACHE_MS) return JSON.parse(row.json);

  try {
    const res = await ask({ method: 'artist.getsimilar', artist: name, autocorrect: '1', limit: '40' });
    if (!res) return [];
    if (res?.error) {
      // 6: Last.fm doesn't know this artist. Remember that; anything else, try again next time.
      if (Number(res.error) === 6) cacheResult(key, []);
      return [];
    }
    const list: SimilarArtist[] = asArray(res?.similarartists?.artist)
      .map((a: any) => ({ name: String(a?.name ?? ''), match: Number(a?.match) || 0 }))
      .filter((a) => a.name);
    cacheResult(key, list);
    return list;
  } catch {
    return [];
  }
}

export interface SimilarTrack {
  name: string;
  artist: string;
  match: number;
}

/**
 * Songs Last.fm considers similar to this one, best first (track.getSimilar: similartracks.track[],
 * each { name, match, artist: { name } }). Cached 30 days in the same table, keyed "track:".
 */
export async function similarTracks(artist: string, track: string): Promise<SimilarTrack[]> {
  if (!config.lastfmApiKey) return [];
  const key = `track:${artistKey(artist)}\u0000${artistKey(track)}`;
  const row = db.prepare('SELECT json, fetched_at FROM lastfm_similar WHERE artist_key = ?').get(key) as
    | { json: string; fetched_at: number }
    | undefined;
  if (row && Date.now() - row.fetched_at < CACHE_MS) return JSON.parse(row.json);
  try {
    const res = await ask({ method: 'track.getsimilar', artist, track, autocorrect: '1', limit: '100' });
    if (!res) return [];
    if (res?.error) {
      if (Number(res.error) === 6) cacheResult(key, []);
      return [];
    }
    const list: SimilarTrack[] = asArray(res?.similartracks?.track)
      .map((t: any) => ({ name: String(t?.name ?? ''), artist: String(t?.artist?.name ?? ''), match: Number(t?.match) || 0 }))
      .filter((t) => t.name && t.artist);
    cacheResult(key, list);
    return list;
  } catch {
    return [];
  }
}

/**
 * An artist's top tags on Last.fm (artist.getTopTags: toptags.tag[], each { name, count 0–100 }), best
 * first, only tags at least TAG_MIN_COUNT strong. For artists whose albums carry no genre at all, so a
 * disliked family still leaves them out. Cached 30 days in the same table, keyed "tags:".
 */
const TAG_MIN_COUNT = 10;
export async function artistTags(name: string): Promise<string[]> {
  if (!config.lastfmApiKey) return [];
  const key = artistKey(name);
  if (!key) return [];
  const cached = cachedArtistTags(name);
  if (cached) return cached;
  try {
    const res = await ask({ method: 'artist.gettoptags', artist: name, autocorrect: '1' });
    if (!res) return [];
    if (res?.error) {
      if (Number(res.error) === 6) cacheResult(`tags:${key}`, []);
      return [];
    }
    const list = asArray(res?.toptags?.tag)
      .map((t: any) => ({ name: String(t?.name ?? '').trim(), count: Number(t?.count) || 0 }))
      .filter((t) => t.name && t.count >= TAG_MIN_COUNT)
      .slice(0, 6)
      .map((t) => t.name);
    cacheResult(`tags:${key}`, list);
    return list;
  } catch {
    return [];
  }
}

/** artistTags from the cache only (undefined: not looked up in the last 30 days). */
export function cachedArtistTags(name: string): string[] | undefined {
  const key = artistKey(name);
  if (!key || !config.lastfmApiKey) return undefined;
  const row = db.prepare('SELECT json, fetched_at FROM lastfm_similar WHERE artist_key = ?').get(`tags:${key}`) as
    | { json: string; fetched_at: number }
    | undefined;
  return row && Date.now() - row.fetched_at < CACHE_MS ? JSON.parse(row.json) : undefined;
}

function cacheResult(key: string, list: unknown[]) {
  db.prepare(
    `INSERT INTO lastfm_similar (artist_key, json, fetched_at) VALUES (?, ?, ?)
     ON CONFLICT(artist_key) DO UPDATE SET json = excluded.json, fetched_at = excluded.fetched_at`,
  ).run(key, JSON.stringify(list), Date.now());
}
