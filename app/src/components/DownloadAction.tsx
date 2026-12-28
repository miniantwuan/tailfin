import { router } from 'expo-router';
import { Alert } from 'react-native';
import { countDownloaded, downloadFailedAlert, downloadsSupported, downloadTracks, removeDownloads, useCanDownload, useDownloads } from '../lib/downloads';
import type { Track } from '../lib/player';
import { useHasVideoDownloads } from '../lib/videoDownloadActions';
import { LabeledIcon, TextButton } from './ui';

/**
 * "Download" on an album or playlist (DESIGN.md §2): shows progress ("12 of 20"), then "Downloaded";
 * tapping that asks to remove them. `groupKey` identifies the album/playlist ("album:<id>").
 */
export function DownloadAction({ tracks, groupKey }: { tracks: Track[]; groupKey: string }) {
  const progress = useDownloads((s) => s.progress[groupKey]);
  const failed = useDownloads((s) => s.failed[groupKey]);
  const have = useDownloads((s) => countDownloaded(s.songs, tracks.map((t) => t.id)));
  const allowed = useCanDownload();
  if (!downloadsSupported || !allowed || !tracks.length) return null;

  const all = have === tracks.length;
  if (progress) {
    return (
      <LabeledIcon
        icon="arrow-down-circle-outline"
        label={`${have} of ${tracks.length}`}
        accessibilityLabel={`Downloading, ${have} of ${tracks.length} songs`}
        loading
        onPress={() => undefined}
      />
    );
  }
  if (all) {
    return (
      <LabeledIcon
        icon="checkmark-circle"
        label="Downloaded"
        checked
        onPress={() =>
          Alert.alert('Remove these downloads?', "They'll stream again when you play them.", [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Remove', style: 'destructive', onPress: () => removeDownloads(tracks.map((t) => t.id)) },
          ])
        }
      />
    );
  }
  const start = async () => {
    const result = await downloadTracks(tracks, groupKey);
    if (result.failed) downloadFailedAlert(result.failed);
  };
  if (failed) {
    return (
      <LabeledIcon
        icon="refresh"
        label={`${failed} failed`}
        accessibilityLabel={`Couldn't download ${failed} ${failed === 1 ? 'song' : 'songs'}. Tap to try again`}
        onPress={start}
      />
    );
  }
  return <LabeledIcon icon="arrow-down-circle-outline" label="Download" onPress={start} />;
}

/**
 * "Go to Downloads", for "Couldn't load…" messages when there's no connection (DESIGN.md §2).
 * Shows nothing when there are no downloads. `video`: the Movies & TV side's Downloads (the Watch tab).
 */
export function GoToDownloads({ video = false }: { video?: boolean }) {
  const hasSongs = useDownloads((s) => Object.keys(s.songs).length > 0);
  const hasVideos = useHasVideoDownloads();
  if (!(video ? hasVideos : hasSongs)) return null;
  return (
    <TextButton
      title="Go to Downloads"
      onPress={() => router.navigate({ pathname: '/library', params: { tab: video ? 'videoDownloads' : 'downloads' } })}
    />
  );
}
