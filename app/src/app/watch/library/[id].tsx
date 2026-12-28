import { Stack, useLocalSearchParams } from 'expo-router';
import { VideoGrid } from '../../../components/VideoGrid';

export { ErrorBoundary } from '../../../components/ScreenError';

/** "See all" on Watch: a whole movies or TV library. */
export default function VideoLibrary() {
  const { id, name, kind } = useLocalSearchParams<{ id: string; name?: string; kind?: string }>();
  const shows = kind === 'tvshows';
  return (
    <>
      <Stack.Screen options={{ title: name ?? (shows ? 'Shows' : 'Movies') }} />
      <VideoGrid libraryId={id} shows={shows} />
    </>
  );
}
