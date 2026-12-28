// Settings › Send feedback (DESIGN.md §2): the draft, what goes with it, and sending.
//
// The draft lives in memory, so leaving the screen by accident keeps it; it's cleared once sent.
// (It doesn't survive the app being closed: the phone's secure storage holds about 2 KB per item.)
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import * as ImagePicker from 'expo-image-picker';
import { create } from 'zustand';
import { deviceDetails } from './device';
import { usePlayer } from './player';
import { twuanflix, TwuanflixError, type FeedbackReport } from './twuanflix';
import { useVideoCast } from './videoCast';

export type FeedbackKind = 'bug' | 'idea';
export const MIN_TEXT = 10;
export const MAX_TEXT = 4000;
const MAX_SIDE = 1600;

export interface Screenshot {
  /** For the thumbnail. */
  uri: string;
  width: number;
  height: number;
  /** JPEG, base64. */
  base64: string;
}

interface Draft {
  kind: FeedbackKind | null;
  text: string;
  screenshot: Screenshot | null;
  includePlaying: boolean;
}

const empty: Draft = { kind: null, text: '', screenshot: null, includePlaying: true };
export const useFeedbackDraft = create<Draft>(() => ({ ...empty }));
export const updateDraft = (patch: Partial<Draft>) => useFeedbackDraft.setState(patch);
export const clearDraft = () => useFeedbackDraft.setState({ ...empty });

// ---------- Where the person was ----------

let lastScreen: string | undefined;
/** Called by the root layout on every navigation. Settings and this form don't count: they're how you get here. */
export function noteScreen(path: string) {
  if (path === '/settings' || path === '/feedback') return;
  lastScreen = path;
}

// ---------- What's playing ----------

type Playing = NonNullable<FeedbackReport['playing']>;

/** A video left playing on a TV, else the current song; undefined when nothing is queued. */
export function whatsPlaying(): Playing | undefined {
  const tv = useVideoCast.getState();
  if (tv.video) return { type: 'video', title: tv.video.title, episode: tv.video.subtitle, on: tv.device ?? undefined };
  const { queue, index, source } = usePlayer.getState();
  const t = queue[index];
  if (!t) return undefined;
  return { type: 'song', title: t.name, artist: t.artist || undefined, album: t.album, source: source ?? undefined };
}

/** True when there's something to include (re-renders when that changes). */
export function useHasPlaying(): boolean {
  const song = usePlayer((s) => s.queue.length > 0);
  const video = useVideoCast((s) => Boolean(s.video));
  return song || video;
}

// ---------- Device ----------

// In lib/device.ts, shared with problem reports and the TV app.
export { deviceDetails };

// ---------- Screenshot ----------

/**
 * Opens the system photo picker (no permission prompt: iOS PHPicker, Android's photo picker) and returns
 * the picture as a JPEG at most 1600 px on its long side. Null when nothing was picked.
 */
export async function pickScreenshot(): Promise<Screenshot | null> {
  const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], allowsEditing: false, quality: 1, exif: false });
  const asset = result.canceled ? undefined : result.assets[0];
  if (!asset) return null;
  const long = Math.max(asset.width, asset.height);
  const context = ImageManipulator.manipulate(asset.uri);
  if (long > MAX_SIDE) context.resize(asset.width >= asset.height ? { width: MAX_SIDE } : { height: MAX_SIDE });
  const image = await context.renderAsync();
  const saved = await image.saveAsync({ format: SaveFormat.JPEG, compress: 0.8, base64: true });
  if (!saved.base64) throw new Error('No image data');
  return { uri: saved.uri, width: saved.width, height: saved.height, base64: saved.base64 };
}

// ---------- Sending ----------

export type SendError = 'offline' | 'tooMany';

/** Sends the draft. Null when sent; 'tooMany' for 429, 'offline' for anything else. */
export async function sendDraft(): Promise<SendError | null> {
  const d = useFeedbackDraft.getState();
  if (!d.kind) return 'offline';
  const playing = d.includePlaying ? whatsPlaying() : undefined;
  try {
    await twuanflix.sendFeedback({
      kind: d.kind,
      text: d.text.trim(),
      ...(playing ? { playing } : {}),
      ...(lastScreen ? { screen: lastScreen } : {}),
      device: deviceDetails(),
      ...(d.screenshot ? { screenshot: { data: d.screenshot.base64, type: 'image/jpeg' as const } } : {}),
    });
    return null;
  } catch (e) {
    return e instanceof TwuanflixError && e.status === 429 ? 'tooMany' : 'offline';
  }
}
