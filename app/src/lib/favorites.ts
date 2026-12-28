// One way to favorite or unfavorite anything (song, album, artist), used by every heart in the app.
//
// It updates every cached list on screen right away (Home, Library > Favorites, album pages…)
// instead of waiting for a refetch, saves to Jellyfin, and undoes everything if Jellyfin refuses.
import type { QueryClient } from '@tanstack/react-query';
import { setFavorite, type Item } from './jellyfin';
import { player } from './player';
import { clearDislikeForFavorite } from './taste';

type Cached = { Items?: Item[]; pages?: { Items?: Item[] }[] } & Partial<Item>;

function patchItem(item: Item, id: string, isFavorite: boolean): Item {
  return item.Id === id ? { ...item, UserData: { ...item.UserData, IsFavorite: isFavorite } } : item;
}

function patchCaches(qc: QueryClient, id: string, isFavorite: boolean) {
  qc.setQueriesData<Cached>({}, (old) => {
    if (!old || typeof old !== 'object') return old;
    if (Array.isArray(old.Items)) return { ...old, Items: old.Items.map((i) => patchItem(i, id, isFavorite)) };
    if (Array.isArray(old.pages)) {
      return { ...old, pages: old.pages.map((p) => (Array.isArray(p.Items) ? { ...p, Items: p.Items.map((i) => patchItem(i, id, isFavorite)) } : p)) };
    }
    if (old.Id === id) return patchItem(old as Item, id, isFavorite) as Cached;
    return old;
  });
  // Favorites lists: an unfavorited item leaves right away.
  if (!isFavorite) {
    for (const key of [['favorites', 'tracks'], ['favorites', 'albums'], ['favorites', 'artists'], ['home', 'favoriteArtists']]) {
      qc.setQueryData<Cached>(key, (old) => (old?.Items ? { ...old, Items: old.Items.filter((i) => i.Id !== id) } : old));
    }
  }
}

/** Favorite or unfavorite an item. Throws if Jellyfin refuses (after undoing the change on screen). */
export async function saveFavorite(qc: QueryClient, id: string, isFavorite: boolean) {
  patchCaches(qc, id, isFavorite);
  player.markFavorite(id, isFavorite);
  try {
    await setFavorite(id, isFavorite);
  } catch (err) {
    patchCaches(qc, id, !isFavorite);
    player.markFavorite(id, !isFavorite);
    throw err;
  }
  // A song is never both favorited and disliked: favoriting takes the Dislike away (DESIGN.md "Dislike shortcuts").
  if (isFavorite) clearDislikeForFavorite(id);
  // Pick up anything the patch couldn't (e.g. a newly favorited item joining a Favorites list).
  qc.invalidateQueries();
}
