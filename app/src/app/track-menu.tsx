// Native sheet for a song's actions (see components/TrackMenu.tsx).
import { TrackMenuSheet } from '../components/TrackMenu';

export default function TrackMenuScreen() {
  return <TrackMenuSheet />;
}

// If this screen crashes, show a fallback here instead of losing the whole app.
export { ErrorBoundary } from '../components/ScreenError';
