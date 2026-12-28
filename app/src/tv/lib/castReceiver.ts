// The TV app as a Cast receiver ("Cast Connect"): a cast from the phone's video player opens this app and
// hands it the video, instead of a web receiver page. From the app's own native module
// (app/modules/tailfin-cast-receiver; Android TV only, and only real in a TV build made with a Cast app ID).
//
// How it goes:
// - setAcceptsCasts(true) once the TV is signed in. Until then (and for music casts, which never ask for the
//   TV app) Google uses the web receiver page.
// - A cast arrives as a load: addLoadListener while a screen is up, takePendingLoad() at start for the cast
//   that opened the app before JS was listening. A load reaches exactly one of the two.
// - While the video plays, setPlayback() on every change of state (and after seeks); the phone reads the
//   state, position and length from it. endPlayback() when the video is over.
// - The phone's play, pause, seek and stop arrive through addCommandListener. So do the remote's media keys
//   while a video is reported: act on them here and report the result with setPlayback().
//
// Everything is a no-op (isAvailable() false) on web, in the phone app, in a TV build without a Cast app ID
// and on a TV without Google Play services. Nothing here throws.
import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo';
import type { CastVideoData } from '../../lib/castTypes';

/** A video the phone cast to this TV (from castVideoData in lib/castTypes.ts). */
export interface CastReceiverLoad {
  itemId: string;
  /** Where to start, as the phone sent it: seconds into the stream it loaded (see CastVideoData.offset). */
  startSeconds: number;
  /** Jellyfin stream indexes the phone had chosen, when it had. */
  audio: number | null;
  sub: number | null;
  playSessionId: string;
  /** Everything the phone sent, as JSON text; castLoadData() parses it. */
  customData?: string;
}

export interface CastReceiverPlayback {
  /** The load this is about (CastReceiverLoad.playSessionId). The module ignores it unless that is the latest load. */
  session: string;
  state: 'playing' | 'paused' | 'buffering';
  positionMs: number;
  /** Google requires a length and a title. */
  durationMs: number;
  title: string;
  subtitle?: string;
  /** Playback speed while playing; 1 when left out. */
  speed?: number;
}

/** Why the video is over; the phone sees it as the Cast idle reason (finished, cancelled, error). */
export type CastReceiverEnd = 'finished' | 'stopped' | 'error';

export type CastReceiverCommand = { type: 'play' | 'pause' | 'stop' } | { type: 'seek'; positionMs: number };

export interface CastReceiverSubscription {
  remove(): void;
}

interface TailfinCastReceiverModule {
  isAvailable(): boolean;
  setAcceptsCasts(value: boolean): void;
  takePendingLoad(): Promise<CastReceiverLoad | null>;
  setPlayback(playback: CastReceiverPlayback): Promise<void>;
  endPlayback(reason: CastReceiverEnd, session: string): Promise<void>;
  addListener(event: 'onLoad', listener: (load: CastReceiverLoad) => void): CastReceiverSubscription;
  addListener(event: 'onCommand', listener: (command: CastReceiverCommand) => void): CastReceiverSubscription;
  takePendingMessages(): Promise<string[]>;
  sendMessage(text: string): Promise<void>;
  addListener(event: 'onMessage', listener: (message: { text: string }) => void): CastReceiverSubscription;
}

const native: TailfinCastReceiverModule | null =
  Platform.OS === 'android' ? requireOptionalNativeModule<TailfinCastReceiverModule>('TailfinCastReceiver') : null;

const NO_SUBSCRIPTION: CastReceiverSubscription = { remove() {} };

/** True when casts can open this app: a TV build with a Cast app ID, and Google's receiver started. */
export function isAvailable(): boolean {
  try {
    return native?.isAvailable() === true;
  } catch {
    return false;
  }
}

/** Whether a cast from the phone's video player may open this app (true while signed in). Kept across restarts. */
export function setAcceptsCasts(value: boolean): void {
  try {
    native?.setAcceptsCasts(value);
  } catch {
    // Unavailable: casts keep going to the web receiver.
  }
}

/** The cast that arrived before anything listened (it may have started the app). Once; then null. */
export async function takePendingLoad(): Promise<CastReceiverLoad | null> {
  try {
    return (await native?.takePendingLoad()) ?? null;
  } catch {
    return null;
  }
}

/** Tells the phone what the player is doing. Call on every change of state and after a seek. */
export async function setPlayback(playback: CastReceiverPlayback): Promise<void> {
  try {
    await native?.setPlayback(playback);
  } catch {
    // Best effort: the video on the TV keeps playing either way.
  }
}

/**
 * The video is over. The phone sees the TV go idle with this reason. `session` is the load it was
 * (CastReceiverLoad.playSessionId): when a newer load has arrived meanwhile, the module ignores the call, so
 * the old player closing can't end the new video.
 */
export async function endPlayback(reason: CastReceiverEnd, session: string): Promise<void> {
  try {
    await native?.endPlayback(reason, session);
  } catch {
    // Best effort.
  }
}

/** A cast arriving while the app runs. A load waits for takePendingLoad() while nothing listens here. */
export function addLoadListener(listener: (load: CastReceiverLoad) => void): CastReceiverSubscription {
  try {
    return native?.addListener('onLoad', listener) ?? NO_SUBSCRIPTION;
  } catch {
    return NO_SUBSCRIPTION;
  }
}

/** Play, pause, seek and stop from the phone (and the remote's media keys while a video is reported). */
export function addCommandListener(listener: (command: CastReceiverCommand) => void): CastReceiverSubscription {
  try {
    return native?.addListener('onCommand', listener) ?? NO_SUBSCRIPTION;
  } catch {
    return NO_SUBSCRIPTION;
  }
}

/** A message from the phone on the app's own Cast channel (music; tv/lib/castMusic.ts), already parsed. */
export function addMessageListener(listener: (message: Record<string, unknown>) => void): CastReceiverSubscription {
  try {
    return native?.addListener('onMessage', (m) => {
      const parsed = parseMessage(m?.text);
      if (parsed) listener(parsed);
    }) ?? NO_SUBSCRIPTION;
  } catch {
    return NO_SUBSCRIPTION;
  }
}

/** The phone's messages that arrived before anything listened (a cast can start the app), once, oldest first. */
export async function takePendingMessages(): Promise<Record<string, unknown>[]> {
  try {
    const all = (await native?.takePendingMessages()) ?? [];
    return all.map(parseMessage).filter((m): m is Record<string, unknown> => m !== null);
  } catch {
    return [];
  }
}

/** To every connected phone. Best effort. */
export async function sendMessage(message: Record<string, unknown>): Promise<void> {
  try {
    await native?.sendMessage(JSON.stringify(message));
  } catch {
    // Best effort.
  }
}

function parseMessage(text: unknown): Record<string, unknown> | null {
  try {
    const m: unknown = typeof text === 'string' ? JSON.parse(text) : null;
    return m && typeof m === 'object' ? (m as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The rest of what the phone sent with a load (title, mediaSourceId, offset, ...), when it can be read. */
export function castLoadData(load: CastReceiverLoad): Partial<CastVideoData> | null {
  try {
    const d: unknown = load.customData ? JSON.parse(load.customData) : null;
    return d && typeof d === 'object' ? (d as Partial<CastVideoData>) : null;
  } catch {
    return null;
  }
}
