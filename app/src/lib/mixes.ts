// Mixes built from existing Jellyfin queries.
import { music, type Item } from './jellyfin';
import { toTrack, type Track } from './player';
import { withoutDisliked } from './taste';

const MIX_SIZE = 50;

/**
 * "Your top songs": most-played songs and favorites, topped up with random songs
 * so a new account with little play history still gets a full mix.
 */
export async function yourMix(): Promise<{ tracks: Track[]; personalCount: number }> {
  const [top, favorites, random] = await Promise.all([
    music.mostPlayedTracks(MIX_SIZE),
    music.favoriteTracks(MIX_SIZE),
    music.shuffleAll(MIX_SIZE),
  ]);
  const seen = new Set<string>();
  const pick = (items: Item[]) =>
    items.filter((i) => {
      if (seen.has(i.Id)) return false;
      seen.add(i.Id);
      return true;
    });
  const personal = pick([...top.Items, ...favorites.Items]);
  const filler = pick(random.Items);
  // Disliked songs and artists stay out (Your music taste), from your own songs and the filler alike.
  const mine = await withoutDisliked(personal.map(toTrack));
  const rest = await withoutDisliked(filler.map(toTrack));
  const tracks = [...mine, ...rest].slice(0, MIX_SIZE);
  // Personal songs come first, so the first `personalCount` tracks are yours.
  return { tracks, personalCount: Math.min(mine.length, MIX_SIZE) };
}
