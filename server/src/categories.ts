// Twuanflix's own movie & TV categories (DESIGN.md "Watch tab rows"): Anime as its own category, and
// every other title only in its main one or two genres, so one stray tag doesn't put a show in a row.
// Worked out here so the rules can change with a server update alone; the app keeps a copy
// (app/src/lib/categories.ts) only as a fallback. Keep the two the same.

/** The fields categorising needs (Jellyfin BaseItemDto; OriginalLanguage is 12.x only). */
export interface VideoItem {
  Id: string;
  Type?: string;
  Genres?: string[];
  Tags?: string[];
  OriginalTitle?: string;
  OriginalLanguage?: string;
  ProductionLocations?: string[];
  ProviderIds?: Record<string, string>;
}

const KANA = /[\u3040-\u30ff\u31f0-\u31ff\uff66-\uff9f]/;

/**
 * Anime = tagged "anime" (or has an anime-database id from a plugin), or animated and Japanese
 * (original language ja, kana in the original title, or made in Japan). Japanese live action isn't
 * animated, so it stays out unless it is tagged anime.
 */
export function isAnime(x: VideoItem): boolean {
  const animation = (x.Genres ?? []).some((g) => /^(animation|anime)$/i.test(g.trim()));
  const tag = (x.Tags ?? []).some((t) => /^anime$/i.test(t.trim()));
  const language = (x.OriginalLanguage ?? '').toLowerCase() === 'ja';
  const kana = KANA.test(x.OriginalTitle ?? '');
  const japan = (x.ProductionLocations ?? []).some((c) => /^japan$/i.test(c.trim()));
  const animeIds = !!(x.ProviderIds && Object.keys(x.ProviderIds).some((k) => /^(anidb|anilist|myanimelist|kitsu)$/i.test(k)));
  return tag || animeIds || (animation && (language || kana || japan));
}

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

/** Rows for the Watch tab: categories with at least `min` titles, Anime first, then the biggest. */
export function categoryRows(catalog: VideoItem[], min = 6, max = 10): { cat: Category; items: VideoItem[] }[] {
  const rows = new Map<string, { cat: Category; items: VideoItem[] }>();
  for (const item of catalog) {
    for (const cat of categoriesOf(item)) {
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
