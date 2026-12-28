// Watch › categories, decided on the server (categories.ts) so the rules can change without an app
// build. The app still fetches the titles itself (fresh watched marks and progress) and only asks
// here which categories each title belongs to.
import { categoriesOf, type Category, type VideoItem } from './categories.js';
import type { TwuanflixUser } from './jellyfin.js';
import { jellyfin } from './mixes.js';

export interface CategoryAssignments {
  /** Every category that has at least one title, A–Z (the app picks rows and order). */
  categories: Category[];
  /** Title id → its category keys, best first. */
  byItem: Record<string, string[]>;
}

const PAGE = 500;
const TTL_MS = 30 * 60_000;
const cache = new Map<string, { at: number; data: CategoryAssignments }>();

export function clearVideoCategories() {
  cache.clear();
}

export async function videoCategoriesFor(user: TwuanflixUser): Promise<CategoryAssignments> {
  const hit = cache.get(user.id);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.data;
  const get = jellyfin(user);
  const page = (start: number) =>
    get<{ Items?: VideoItem[]; TotalRecordCount?: number }>('/Items', {
      IncludeItemTypes: 'Movie,Series',
      Recursive: 'true',
      Fields: 'Genres,Tags,ProductionLocations,OriginalTitle,ProviderIds',
      EnableImages: 'false',
      EnableUserData: 'false',
      SortBy: 'SortName',
      StartIndex: String(start),
      Limit: String(PAGE),
      EnableTotalRecordCount: start === 0 ? 'true' : 'false',
    });
  const first = await page(0);
  const items = [...(first.Items ?? [])];
  const total = Math.min(first.TotalRecordCount ?? items.length, 50_000);
  for (let start = PAGE; start < total; start += PAGE * 4) {
    const pages = await Promise.all([0, 1, 2, 3].map((k) => start + k * PAGE).filter((n) => n < total).map(page));
    for (const p of pages) items.push(...(p.Items ?? []));
  }
  const byItem: Record<string, string[]> = {};
  const cats = new Map<string, Category>();
  for (const item of items) {
    const list = categoriesOf(item);
    byItem[item.Id] = list.map((c) => c.key);
    for (const c of list) cats.set(c.key, c);
  }
  const data = { categories: [...cats.values()].sort((a, b) => a.name.localeCompare(b.name)), byItem };
  cache.set(user.id, { at: Date.now(), data });
  return data;
}
