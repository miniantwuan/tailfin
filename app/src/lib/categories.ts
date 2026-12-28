// Twuanflix's own movie & TV categories (DESIGN.md "Watch tab rows"): Anime as its own category, and
// every other title only in its main one or two genres, so one stray tag doesn't put a show in a row.
// The Twuanflix server decides them (server/src/categories.ts) so the rules can change without an app
// build; these are the same rules, used only for titles the server doesn't know yet or without a server.
import { isAnime, type VideoItem } from './jellyfin';

export interface Category {
  key: string;
  name: string;
}

export const ANIME: Category = { key: 'anime', name: 'Anime' };
export const ANIMATION: Category = { key: 'animation', name: 'Animation' };

// TMDB's movie and TV genre names, grouped into the categories people expect.
const GROUPS: { cat: Category; genres: string[]; specific: boolean }[] = [
  { cat: { key: 'horror', name: 'Horror' }, genres: ['horror'], specific: true },
  { cat: { key: 'scifi', name: 'Sci-Fi & Fantasy' }, genres: ['science fiction', 'sci-fi & fantasy', 'fantasy', 'sci-fi'], specific: true },
  { cat: { key: 'crime', name: 'Crime & Thriller' }, genres: ['crime', 'mystery', 'thriller', 'suspense'], specific: true },
  { cat: { key: 'action', name: 'Action & Adventure' }, genres: ['action', 'adventure', 'action & adventure'], specific: true },
  { cat: { key: 'romance', name: 'Romance' }, genres: ['romance'], specific: true },
  { cat: { key: 'documentary', name: 'Documentary' }, genres: ['documentary'], specific: true },
  { cat: { key: 'history', name: 'History & War' }, genres: ['history', 'war', 'war & politics', 'western'], specific: true },
  { cat: { key: 'drama', name: 'Drama' }, genres: ['drama'], specific: false },
  { cat: { key: 'comedy', name: 'Comedy' }, genres: ['comedy'], specific: false },
  { cat: { key: 'family', name: 'Family' }, genres: ['family', 'kids'], specific: false },
];
const BY_GENRE = new Map(GROUPS.flatMap((g, order) => g.genres.map((name) => [name, { ...g, order }] as const)));
const MAIN = 2;

/** The categories a title belongs to: Anime or Animation first when it's animated, then its main genres. */
export function categoriesOf(item: VideoItem): Category[] {
  const genres = (item.Genres ?? []).map((g) => g.trim().toLowerCase());
  const out: Category[] = [];
  if (isAnime(item)) out.push(ANIME);
  else if (genres.includes('animation')) out.push(ANIMATION);
  // Each genre once, in the source's order; specific genres (Horror, Sci-Fi…) win over broad ones.
  const seen = new Set<string>();
  const found = genres
    .map((g, i) => ({ g: BY_GENRE.get(g), i }))
    .filter((x): x is { g: NonNullable<typeof x.g>; i: number } => Boolean(x.g) && !seen.has(x.g!.cat.key) && Boolean(seen.add(x.g!.cat.key)))
    .sort((a, b) => Number(b.g.specific) - Number(a.g.specific) || a.i - b.i);
  for (const f of found.slice(0, MAIN)) out.push(f.g.cat);
  return out;
}

/** Which categories each title is in, as the Twuanflix server decided (GET /api/video/categories). */
export interface CategoryAssignments {
  categories: Category[];
  byItem: Record<string, string[]>;
}

/** A title's categories: the server's answer when it has one for this title, else the app's own rules. */
export function categoriesFor(item: VideoItem, assigned?: CategoryAssignments): Category[] {
  const keys = assigned?.byItem[item.Id];
  if (!keys) return categoriesOf(item);
  const byKey = new Map(assigned!.categories.map((c) => [c.key, c]));
  return keys.map((k) => byKey.get(k)).filter((c): c is Category => Boolean(c));
}

/** Rows for the Watch tab: categories with at least `min` titles, Anime first, then the biggest. */
export function categoryRows(catalog: VideoItem[], min = 6, max = 10, assigned?: CategoryAssignments): { cat: Category; items: VideoItem[] }[] {
  const rows = new Map<string, { cat: Category; items: VideoItem[] }>();
  for (const item of catalog) {
    for (const cat of categoriesFor(item, assigned)) {
      const row = rows.get(cat.key) ?? { cat, items: [] };
      row.items.push(item);
      rows.set(cat.key, row);
    }
  }
  return [...rows.values()]
    .filter((r) => r.items.length >= min)
    .sort((a, b) => Number(b.cat.key === 'anime') - Number(a.cat.key === 'anime') || b.items.length - a.items.length)
    .slice(0, max);
}

/** A fresh order each day: the same all day, different tomorrow. */
export function dailyShuffle<T>(items: T[], seedText: string, day = new Date().toDateString()): T[] {
  let h = 2166136261;
  for (const c of `${day}|${seedText}`) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    h = Math.imul(h ^ (h >>> 15), 2246822507) >>> 0;
    const j = h % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
