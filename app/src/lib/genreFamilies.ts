// Library › Genres: from the Twuanflix server when there is one (so genre rules can change with a
// server update alone), else worked out in the app with the same rules (lib/genres.ts).
import { music, type GenreFamilyInfo } from './jellyfin';
import { twuanflix, twuanflixConfigured } from './twuanflix';

export const GENRE_FAMILIES_KEY = ['music', 'genreFamilies'];

export async function loadGenreFamilies(): Promise<GenreFamilyInfo[]> {
  if (twuanflixConfigured()) {
    try {
      return (await twuanflix.genreFamilies()).families;
    } catch {
      // Server unreachable or older than this app: fall back to the app's own copy of the rules.
    }
  }
  return music.genreFamilies({});
}
