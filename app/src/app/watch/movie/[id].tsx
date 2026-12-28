import { useQuery } from '@tanstack/react-query';
import { useLocalSearchParams } from 'expo-router';
import { ScrollView } from 'react-native';
import { FavoriteAction } from '../../../components/FavoriteAction';
import { Button, Loading, Message } from '../../../components/ui';
import { VideoHeader } from '../../../components/VideoHeader';
import { MovieDownloadAction } from '../../../components/VideoDownloadControls';
import { WatchedAction } from '../../../components/WatchedAction';
import { video } from '../../../lib/jellyfin';
import { colors, space } from '../../../lib/theme';
import { clock, playVideo, resumeSeconds } from '../../../lib/watch';
import { useVideoDownloadChecks } from '../../../lib/videoDownloadActions';
import { useVideoDownload } from '../../../lib/videoDownloads';

export { ErrorBoundary } from '../../../components/ScreenError';

export default function Movie() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const q = useQuery({ queryKey: ['video', 'item', id], queryFn: () => video.item(id) });
  // Download is offered when the account allows it and this phone can play the file as it is.
  const { allowed, checks, pending } = useVideoDownloadChecks(id ? [id] : []);
  const download = useVideoDownload(id);
  if (q.isLoading) return <Loading />;
  if (q.isError)
    return (
      <Message
        title="Couldn't load this movie"
        detail="Check your connection to Jellyfin and try again."
        action={<Button title="Try again" variant="secondary" loading={q.isRefetching} onPress={() => q.refetch()} />}
      />
    );
  if (!q.data) return <Message icon="film-outline" title="Movie not found" detail="It may have been removed from Jellyfin." />;
  const m = q.data;
  const resume = resumeSeconds(m);
  const check = checks[m.Id] ?? checks[id];
  // Only says why when the account may download but this file can't be saved (DESIGN.md §2).
  const cantSave = allowed && !download && check && !check.ok;
  return (
    <ScrollView style={{ backgroundColor: colors.bg }} contentContainerStyle={{ paddingBottom: space.xxl }}>
      <VideoHeader
        item={m}
        actions={
          <>
            <Button title={resume > 0 ? `Resume ${clock(resume)}` : 'Play'} icon="play" onPress={() => playVideo(m)} style={{ flex: 1 }} />
            {resume > 0 && <Button title="Play from start" variant="secondary" onPress={() => playVideo(m, { fromStart: true })} style={{ flex: 1 }} />}
          </>
        }
        secondary={
          <>
            <FavoriteAction itemId={m.Id} isFavorite={m.UserData?.IsFavorite} />
            <WatchedAction itemId={m.Id} played={m.UserData?.Played} />
            <MovieDownloadAction item={m} offered={Boolean(check?.ok)} checking={pending} />
          </>
        }
        note={
          download?.state === 'waiting-wifi'
            ? 'Waiting for Wi-Fi to download.'
            : cantSave
              ? "This file can't be saved to this phone."
              : undefined
        }
      />
    </ScrollView>
  );
}
