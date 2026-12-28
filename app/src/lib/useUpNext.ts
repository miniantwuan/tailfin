// The phone's one "Continue watching" row (DESIGN.md "Watch"; owner, 2026-12-25): what you stopped in the
// middle of and each show's next episode together, most recently watched first, one tile per show. The
// same rule and code as the TV (tv/lib/upNext).
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { LAST_WATCHED_KEY, mergeUpNext } from '../tv/lib/upNext';
import { video, type VideoItem } from './jellyfin';
import { twuanflix, twuanflixConfigured } from './twuanflix';
import { NEXT_UP_HIDDEN_KEY, withoutHidden, type VideoMenuContext } from './videoMenu';
import { resumeSeconds } from './watch';

export function useUpNext() {
  const resume = useQuery({ queryKey: ['video', 'resume'], queryFn: () => video.continueWatching(20) });
  const nextUp = useQuery({ queryKey: ['video', 'nextUp'], queryFn: () => video.nextUp(20) });
  // Shows this person removed from Next up (kept on the Tailfin server; none without one).
  const hidden = useQuery({ queryKey: NEXT_UP_HIDDEN_KEY, queryFn: twuanflix.nextUpHidden, enabled: twuanflixConfigured(), retry: 0, staleTime: 5 * 60_000 });
  // When each show was last watched, to place its next episode among the half-watched things.
  const watched = useQuery({ queryKey: LAST_WATCHED_KEY, queryFn: () => video.lastWatchedEpisodes(100) });
  // Waits for the removed-shows list so removed shows don't flash back.
  const loading = resume.isLoading || nextUp.isLoading || watched.isLoading || (twuanflixConfigured() && hidden.isLoading);
  const items = useMemo(
    () => (loading ? [] : mergeUpNext(resume.data ?? [], withoutHidden(nextUp.data ?? [], hidden.data), watched.data)),
    [loading, resume.data, nextUp.data, hidden.data, watched.data],
  );
  return { items, loading, queries: [resume, nextUp, watched] as const };
}

/** A next episode (nothing watched of it yet) offers "Hide next episode" in its menu. */
export const upNextMenu = (i: VideoItem): VideoMenuContext | undefined => (resumeSeconds(i) > 0 ? undefined : 'nextUp');
