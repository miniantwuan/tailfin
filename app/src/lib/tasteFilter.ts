// What the app's own picks (Shuffle all, radio, Your top songs, genre radio) do with a song, given the
// person's music taste (DESIGN.md "Your music taste and the DJ" › What the four choices mean). Pure, so
// it's unit tested (test/tasteFilter.test.mjs); lib/taste.ts feeds it the server's filter and this phone's
// own changes.
//
// Dislike: left out. Less: kept with the chance `lessKeep` (about half as often). An artist's own choice
// wins over the server's lists; a song's own choice wins over its artist's.
import type { TasteChoice, TasteFilter, TasteFilterList } from './twuanflix';

/** The server's id form (server/src/tasteRules.ts normId): lowercase, no dashes. */
export const normId = (id: string) => id.replace(/-/g, '').toLowerCase();
export const nameKey = (name: string) => name.trim().toLowerCase();

/** Half as often, when the server doesn't say (the contract's default). */
export const DEFAULT_LESS_KEEP = 0.5;

export type Verdict = 'keep' | 'less' | 'drop';

/** Changes made on this phone that the server's filter may not have yet: songs by id, artists by id and `name:<key>`. */
export interface LocalChoices {
  songs: Record<string, TasteChoice>;
  artists: Record<string, TasteChoice>;
}

export interface SongRef {
  id: string;
  /** "Artist A, Artist B": the first is the main artist. */
  artist: string;
  artistId?: string;
}

interface Lists {
  songIds: Set<string>;
  artistIds: Set<string>;
  artistNames: Set<string>;
}
const lists = (l?: TasteFilterList): Lists => ({
  songIds: new Set((l?.songIds ?? []).map(normId)),
  artistIds: new Set((l?.artistIds ?? []).map(normId)),
  artistNames: new Set((l?.artistNames ?? []).map(nameKey)),
});

const fromChoice = (c: TasteChoice | undefined): Verdict | undefined =>
  c === 'dislike' ? 'drop' : c === 'less' ? 'less' : c === 'more' || c === 'normal' ? 'keep' : undefined;

/** Builds the verdict for one song. Families are already folded into the server's artist lists. */
export function makeJudge(filter: TasteFilter | null, local: LocalChoices) {
  const out = lists(filter ?? undefined);
  const less = lists(filter?.less);
  return (t: SongRef): Verdict => {
    const id = normId(t.id);
    const songLocal = fromChoice(local.songs[id]);
    if (songLocal && songLocal !== 'keep') return songLocal;
    if (!songLocal) {
      if (out.songIds.has(id)) return 'drop';
      if (less.songIds.has(id)) return 'less';
    }
    const name = nameKey(t.artist.split(', ')[0] ?? '');
    const aid = t.artistId ? normId(t.artistId) : undefined;
    const artistLocal = fromChoice((aid && local.artists[aid]) || local.artists[`name:${name}`] || undefined);
    if (artistLocal) return artistLocal;
    if ((aid && out.artistIds.has(aid)) || out.artistNames.has(name)) return 'drop';
    if ((aid && less.artistIds.has(aid)) || less.artistNames.has(name)) return 'less';
    return 'keep';
  };
}

/**
 * Keeps the songs the person's taste allows: Dislike out, Less kept with the chance `lessKeep`.
 * `keep(t, i)` returns true for songs that always stay (a radio's seed song or seed artist).
 * `random` is injectable for tests.
 */
export function applyTaste<T extends SongRef>(
  tracks: T[],
  filter: TasteFilter | null,
  local: LocalChoices,
  opts: { always?: (t: T, i: number) => boolean; random?: () => number } = {},
): T[] {
  const judge = makeJudge(filter, local);
  const keepChance = Math.min(1, Math.max(0, filter?.lessKeep ?? DEFAULT_LESS_KEEP));
  const random = opts.random ?? Math.random;
  return tracks.filter((t, i) => {
    if (opts.always?.(t, i)) return true;
    const v = judge(t);
    return v === 'keep' || (v === 'less' && random() < keepChance);
  });
}
