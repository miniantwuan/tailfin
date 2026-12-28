// Similar artists, for the DJ's next artist and genre changes, mixes, Discover and radio.
// Sources: Last.fm (artist.getSimilar) while its key can read, which since 2026-12-01 needs a paid Pro
// account; else ListenBrainz, which is free and needs no key, by MusicBrainz artist id (given, or
// remembered from the library: listeningProfile calls rememberArtistMbids). Both checked live 2026-12-18:
// 1. <LISTENBRAINZ_LABS_URL>/similar-artists/json?artist_mbids=<mbid>&algorithm=<LB_ALGORITHM> answers
//    [{ artist_mbid, name, score, ... }], best first, [] when it knows none. Scores are listening-session
//    counts, so they only mean something next to each other: match = score / the best one's score.
// 2. If that fails (ListenBrainz calls this host experimental), the main API's
//    <LISTENBRAINZ_URL>/1/lb-radio/artist/<mbid>?mode=easy&... : { <artist mbid>: [{ similar_artist_mbid,
//    similar_artist_name, ... }] }, a random draw in id order with no score, so all get the same match. Not
//    cached for long: the scored list is asked again after an hour.
// Scored answers are cached 30 days ("none" too); a failure is retried after an hour.
import { artistKey, lastfmUsable, similarArtists as lastfmSimilar, type SimilarArtist } from './lastfm.js';
import { cachedLookup, logLookupFailure, storeLookup } from './genreLookup.js';
import { requestJson } from './http.js';
import { MB_USER_AGENT } from './lidarr.js';

export type { SimilarArtist };

const LB_URL = (process.env.LISTENBRAINZ_URL || 'https://api.listenbrainz.org').replace(/\/+$/, '');
const LB_LABS_URL = (process.env.LISTENBRAINZ_LABS_URL || 'https://labs.api.listenbrainz.org').replace(/\/+$/, '');
/** The similarity data set that ListenBrainz's own artist pages use: all listens, at most 100 artists. */
const LB_ALGORITHM = 'session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30';
const MAX_SIMILAR = 40;
/** How similar an artist from the unscored fallback counts (0-1). */
const UNSCORED_MATCH = 0.5;
const RETRY_MS = 60 * 60 * 1000;
const GAP_MS = 400;
const failedAt = new Map<string, number>();
const inFlight = new Map<string, Promise<SimilarArtist[]>>();
let nextSlot = 0;
const turn = async () => {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + GAP_MS;
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
};

const mbidByKey = new Map<string, string>();
/** Remembers the library's artists' MusicBrainz ids, so a lookup by name can use ListenBrainz. */
export function rememberArtistMbids(artists: Iterable<{ Name: string; mbid?: string }>) {
  for (const a of artists) if (a.mbid) mbidByKey.set(artistKey(a.Name), a.mbid.toLowerCase());
}

const isMbid = (s?: string) => Boolean(s && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s));

const headers = { 'User-Agent': MB_USER_AGENT };

/** An answer's artists as SimilarArtist: named, once each, without the artist asked about. */
function tidy(id: string, list: { name: unknown; mbid: unknown; match: number }[]): SimilarArtist[] {
  const seen = new Set<string>([id]);
  const out: SimilarArtist[] = [];
  for (const a of list) {
    const name = String(a.name ?? '').trim();
    const mbid = String(a.mbid ?? '').toLowerCase();
    if (!name || seen.has(mbid || name)) continue;
    seen.add(mbid || name);
    out.push(isMbid(mbid) ? { name, match: a.match, mbid } : { name, match: a.match });
  }
  return out;
}

async function scored(id: string): Promise<SimilarArtist[]> {
  await turn();
  const qs = new URLSearchParams({ artist_mbids: id, algorithm: LB_ALGORITHM });
  const res = await requestJson<unknown>('ListenBrainz', `${LB_LABS_URL}/similar-artists/json?${qs}`, { headers, timeoutMs: 10_000 });
  if (!Array.isArray(res)) throw new Error('ListenBrainz: unexpected answer from similar-artists');
  const list = (res as any[]).map((a) => ({ name: a?.name, mbid: a?.artist_mbid, score: Number(a?.score) || 0 })).sort((a, b) => b.score - a.score);
  const best = list[0]?.score || 1;
  return tidy(id, list.map((a) => ({ ...a, match: a.score / best }))).slice(0, MAX_SIMILAR);
}

async function unscored(id: string): Promise<SimilarArtist[]> {
  await turn();
  const qs = new URLSearchParams({ mode: 'easy', max_similar_artists: String(MAX_SIMILAR), max_recordings_per_artist: '1', pop_begin: '0', pop_end: '100' });
  const res = await requestJson<unknown>('ListenBrainz', `${LB_URL}/1/lb-radio/artist/${id}?${qs}`, { headers, timeoutMs: 10_000 });
  const entries: any[] = res && typeof res === 'object' ? Object.values(res as object).flat() : [];
  return tidy(id, entries.map((e) => ({ name: e?.similar_artist_name, mbid: e?.similar_artist_mbid, match: UNSCORED_MATCH })));
}

/** Unscored answers, kept until the scored list is worth asking again. */
const stopgap = new Map<string, SimilarArtist[]>();

/** ListenBrainz's similar artists for a MusicBrainz artist id, most similar first (best match 1). */
function listenBrainzSimilar(mbid: string): Promise<SimilarArtist[]> {
  const id = mbid.toLowerCase();
  const key = `lbsim:${id}`;
  const hit = cachedLookup<SimilarArtist>(key);
  if (hit) return Promise.resolve(hit);
  if (Date.now() - (failedAt.get(key) ?? 0) < RETRY_MS) return Promise.resolve(stopgap.get(key) ?? []);
  let p = inFlight.get(key);
  if (!p) {
    p = (async () => {
      try {
        const list = await scored(id);
        storeLookup(key, list);
        stopgap.delete(key);
        return list;
      } catch (err) {
        logLookupFailure('ListenBrainz similar artists', err);
        failedAt.set(key, Date.now());
      }
      try {
        const list = await unscored(id);
        stopgap.set(key, list);
        return list;
      } catch (err) {
        logLookupFailure('ListenBrainz radio', err);
        return stopgap.get(key) ?? [];
      }
    })().finally(() => inFlight.delete(key));
    inFlight.set(key, p);
  }
  return p;
}

/** Artists similar to this one: Last.fm while usable and it knows them, else ListenBrainz (needs the MusicBrainz id). */
export async function similarArtists(name: string, mbid?: string): Promise<SimilarArtist[]> {
  if (lastfmUsable()) {
    const fromLastfm = await lastfmSimilar(name);
    if (fromLastfm.length) return fromLastfm;
  }
  const id = isMbid(mbid) ? mbid! : mbidByKey.get(artistKey(name));
  return id ? listenBrainzSimilar(id) : [];
}
