// The app's one React Query client (shared with non-React code, e.g. the video download engine refreshing
// Continue watching after offline plays reach Jellyfin).
import { QueryClient } from '@tanstack/react-query';

export const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 60_000, retry: 1 } },
});
