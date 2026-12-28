// Native sheet for "Play on TV" (see components/PlayOnTvButton.tsx), a formSheet route like
// Subtitles & audio, so iOS layers it above the full-screen video player and Now Playing.
import { PlayOnTvSheet } from '../components/PlayOnTvButton';

export default function PlayOnTvScreen() {
  return <PlayOnTvSheet />;
}

export { ErrorBoundary } from '../components/ScreenError';
