// Watch categories from the Twuanflix server (so the rules can change with a server update alone).
// Without a server, or if it can't answer, the app's own rules are used (undefined here).
import { useQuery } from '@tanstack/react-query';
import type { CategoryAssignments } from './categories';
import { twuanflix, twuanflixConfigured } from './twuanflix';

async function load(): Promise<CategoryAssignments | null> {
  if (!twuanflixConfigured()) return null;
  try {
    return await twuanflix.videoCategories();
  } catch {
    return null; // unreachable or an older server: fall back to the app's rules
  }
}

/** `assigned` is undefined without a server; `ready` once the answer (or the fallback) is known. */
export function useCategoryAssignments() {
  const q = useQuery({ queryKey: ['video', 'categoryAssignments'], queryFn: load, staleTime: 30 * 60_000 });
  return { assigned: q.data ?? undefined, ready: !q.isLoading };
}
