// Google Cast stand-in for the web preview (phones use cast.native.ts). Off unless the preview sets
// localStorage "twuanflix.fakeCast" = "1"; then a pretend TV, "Living Room TV", answers like the real
// receiver would (loads, plays, pauses, seeks, ends; for music, a queue that moves on by itself), so the
// casting screens and the handover logic can be checked without a TV. Nothing here reaches the phones.
import { MaterialIcons } from '@expo/vector-icons';
import { createElement, useMemo } from 'react';
import { Alert, Pressable } from 'react-native';
import { create } from 'zustand';
import { castVideoData, type CastClient, type CastDeviceEntry, type CastDeviceInfo, type CastQueueItem, type CastStatus } from './castTypes';

const enabled = (() => {
  try {
    return globalThis.localStorage?.getItem('twuanflix.fakeCast') === '1';
  } catch {
    return false;
  }
})();

/**
 * The preview can show the iPhone-only "AirPlay and Bluetooth" row of the Play on TV picker
 * (localStorage "twuanflix.fakeAirPlay" = "1"); it does nothing here, Apple's picker exists only on iPhone.
 */
export const PREVIEW_AIRPLAY = (() => {
  try {
    return globalThis.localStorage?.getItem('twuanflix.fakeAirPlay') === '1';
  } catch {
    return false;
  }
})();

/**
 * The preview can make the pretend TV fail a load, like a real receiver that can't play a stream
 * (localStorage "twuanflix.fakeCastFail"): "1" buffers, then gives up and drops the media (idle, error,
 * no media left); "silent" never gets past loading (the app's timeout has to notice). Read at each load.
 */
function failMode(): '1' | 'silent' | null {
  try {
    const v = globalThis.localStorage?.getItem('twuanflix.fakeCastFail');
    return v === '1' || v === 'silent' ? v : null;
  } catch {
    return null;
  }
}
/** Plays the failure `mode` after a load: buffering, then (mode "1") idle with an error and no media. */
function failLoad(mode: '1' | 'silent') {
  clearInterval(ticker);
  if (mode === 'silent') return;
  setTimeout(() => setState('buffering'), 300);
  setTimeout(() => tv.setState({ status: { playerState: 'idle', idleReason: 'error' }, queue: [] }), 1500);
}

interface FakeTv {
  connected: boolean;
  status: CastStatus | null;
  position: number;
  duration: number;
  /** Text track ids switched on. */
  textTracks: number[];
  /** What the last load asked for, so the preview can check the handover. */
  lastLoad?: { url: string; startTime: number; activeTextTrackId?: number };
  /** Music: the queue the TV holds (oldest first), and whether it repeats the current song. */
  queue: { itemId: number; item: CastQueueItem }[];
  repeat: 'off' | 'single';
}
const tv = create<FakeTv>(() => ({ connected: false, status: null, position: 0, duration: 0, textTracks: [], queue: [], repeat: 'off' }));
const DEVICE: CastDeviceInfo = { id: 'fake-living-room', name: 'Living Room TV', model: 'SHIELD Android TV', video: true };
const SPEAKER: CastDeviceInfo = { id: 'fake-kitchen-speaker', name: 'Kitchen speaker', model: 'Google Nest Mini', video: false };
/** Which pretend device is connected (the speaker only for music checks). */
let connectedTo: CastDeviceInfo = DEVICE;
// A speaker too, so the preview shows that videos list screens only.
const DEVICES: CastDeviceEntry[] = enabled
  ? [
      { id: 'fake-living-room', name: DEVICE.name, model: DEVICE.model, video: true },
      { id: 'fake-kitchen-speaker', name: SPEAKER.name, model: SPEAKER.model, video: false },
    ]
  : [];
let nextItemId = 1;

/** The status for queue item `itemId`, the way the receiver reports it (customData, ids, the queue). */
function queueStatus(itemId: number, playerState: CastStatus['playerState'], idleReason: CastStatus['idleReason'] = null): CastStatus {
  const { queue, repeat } = tv.getState();
  const cur = queue.find((q) => q.itemId === itemId);
  return {
    playerState,
    idleReason,
    playSessionId: cur?.item.customData.playSessionId,
    customData: cur?.item.customData,
    currentItemId: itemId,
    queueItems: queue.map((q) => ({ itemId: q.itemId, customData: q.item.customData })),
    repeatMode: repeat,
  };
}

/** Starts queue item `itemId` from `position`, like the receiver: loading, buffering, then playing. */
function playItem(itemId: number, position: number) {
  const cur = tv.getState().queue.find((q) => q.itemId === itemId);
  if (!cur) return;
  tv.setState({ status: queueStatus(itemId, 'buffering'), position, duration: cur.item.duration });
  setTimeout(() => {
    const s = tv.getState().status;
    if (s?.currentItemId === itemId && s.playerState === 'buffering') tv.setState({ status: queueStatus(itemId, 'playing') });
  }, 500);
  startTicking();
}

let ticker: ReturnType<typeof setInterval> | undefined;
function startTicking() {
  clearInterval(ticker);
  ticker = setInterval(() => {
    const s = tv.getState();
    if (s.status?.playerState !== 'playing') return;
    const position = s.position + 1;
    if (s.duration > 0 && position >= s.duration) {
      // A music queue moves on (or repeats the song); a video, or the end of the queue, goes idle.
      const at = s.queue.findIndex((q) => q.itemId === s.status?.currentItemId);
      if (at >= 0 && s.repeat === 'single') playItem(s.queue[at].itemId, 0);
      else if (at >= 0 && s.queue[at + 1]) playItem(s.queue[at + 1].itemId, 0);
      else tv.setState({ position: s.duration, status: { ...s.status, playerState: 'idle', idleReason: 'finished' } });
    } else tv.setState({ position });
  }, 1000);
}
const setState = (playerState: CastStatus['playerState'], idleReason?: CastStatus['idleReason']) =>
  tv.setState((s) => ({ status: s.status ? { ...s.status, playerState, idleReason } : s.status }));
const step = (by: 1 | -1) => {
  const { queue, status } = tv.getState();
  const at = queue.findIndex((q) => q.itemId === status?.currentItemId);
  const to = queue[at + by];
  if (at >= 0 && to) playItem(to.itemId, 0);
};

const client: CastClient = {
  async load(c, itemId) {
    tv.setState({
      status: { playerState: 'loading', idleReason: null, playSessionId: c.playSessionId, customData: castVideoData(c, itemId) },
      // Like a real TV, in stream time (a progressive transcode starts at c.streamOffset).
      position: c.startTime - c.streamOffset,
      duration: c.duration - c.streamOffset,
      textTracks: c.activeTextTrackId !== undefined ? [c.activeTextTrackId] : [],
      lastLoad: { url: c.url, startTime: c.startTime, activeTextTrackId: c.activeTextTrackId },
      queue: [],
      repeat: 'off',
    });
    const fail = failMode();
    if (fail) return failLoad(fail);
    setTimeout(() => setState('buffering'), 300);
    setTimeout(() => setState('playing'), 900);
    startTicking();
  },
  play: async () => setState('playing'),
  pause: async () => setState('paused'),
  seek: async (seconds) => void tv.setState({ position: Math.max(0, seconds) }),
  setTextTrack: async (id) => void tv.setState({ textTracks: id === null ? [] : [id] }),
  stop: async () => setState('idle', 'cancelled'),
  async loadQueue(q) {
    const queue = q.items.map((item) => ({ itemId: nextItemId++, item }));
    const start = queue[q.startIndex] ?? queue[0];
    tv.setState({ queue, repeat: q.repeat, textTracks: [], lastLoad: { url: start?.item.url ?? '', startTime: q.startTime } });
    const fail = failMode();
    if (fail && start) {
      tv.setState({ status: queueStatus(start.itemId, 'loading'), position: q.startTime });
      return failLoad(fail);
    }
    if (start) playItem(start.itemId, q.startTime);
  },
  async insertItems(items, beforeItemId) {
    tv.setState((s) => {
      const at = beforeItemId === null ? -1 : s.queue.findIndex((x) => x.itemId === beforeItemId);
      const added = items.map((item) => ({ itemId: nextItemId++, item }));
      const queue = at < 0 ? [...s.queue, ...added] : [...s.queue.slice(0, at), ...added, ...s.queue.slice(at)];
      return { queue, status: s.status?.currentItemId !== undefined ? { ...s.status, queueItems: queue.map((x) => ({ itemId: x.itemId, customData: x.item.customData })) } : s.status };
    });
  },
  next: async () => step(1),
  previous: async () => step(-1),
};

// Lets the capture script look at what the app sent the pretend TV.
if (enabled) (globalThis as { __fakeTv?: typeof tv }).__fakeTv = tv;
// The web build shows no alerts (react-native-web's Alert does nothing): note them, so the capture script
// can tell the app raised one (and draw it for the screenshot).
if (enabled) {
  const shown: { title?: string | null; message?: string | null }[] = [];
  (globalThis as { __alerts?: typeof shown }).__alerts = shown;
  const original = Alert.alert.bind(Alert);
  Alert.alert = (title, message, ...rest) => {
    shown.push({ title, message });
    return original(title, message, ...rest);
  };
}

export function useCastAvailable(): boolean {
  return enabled;
}

export function useCastClient(): CastClient | null {
  return tv((s) => s.connected) ? client : null;
}

export function useCastDevice(): CastDeviceInfo | null {
  return tv((s) => s.connected) ? connectedTo : null;
}

export function useCastStatus(): CastStatus | null {
  return tv((s) => s.status);
}

/**
 * The preview can make the pretend TV report its position only when its status changes
 * (localStorage "twuanflix.fakeCastNoProgress" = "1"), as react-native-google-cast does on an iPhone once
 * its progress timer has stopped (see castFeed.ts): the app's own clock must keep the time moving.
 */
const noProgress = (() => {
  try {
    return enabled && globalThis.localStorage?.getItem('twuanflix.fakeCastNoProgress') === '1';
  } catch {
    return false;
  }
})();

export function useCastPosition(): number | null {
  const live = tv((s) => (s.status ? s.position : null));
  const status = tv((s) => s.status);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const atStatus = useMemo(() => (status ? tv.getState().position : null), [status]);
  return noProgress ? atStatus : live;
}

/** The pretend TV, as the "Play on TV" picker lists it (empty unless the preview turned it on). */
export function useCastDevices(): CastDeviceEntry[] {
  return DEVICES;
}

/** Connects to the pretend TV, like SessionManager.startSession. */
export async function connectCast(deviceId: string): Promise<boolean> {
  const d = [DEVICE, SPEAKER].find((x) => x.id === deviceId);
  if (!enabled || !d) return false;
  connectedTo = d;
  tv.setState({ connected: true });
  return true;
}

/** Phones only (cast.native.ts): the pretend TV has no TV app to open. */
export async function setCastPurpose(_video: boolean): Promise<void> {}
/** Phones only: the pretend TV has no message channel, so it always counts as the receiver page. */
export type CastChannelState = 'open' | 'none' | 'closed';
export function onCastChannel(listener: (state: CastChannelState) => void): () => void {
  listener('none');
  return () => undefined;
}
const messageListeners = new Set<(message: Record<string, unknown>) => void>();
export function onCastMessage(listener: (message: Record<string, unknown>) => void): () => void {
  messageListeners.add(listener);
  return () => messageListeners.delete(listener);
}
// The capture scripts speak as the TV app would on its own channel ("video.next", "video.end").
if (enabled) (globalThis as { __fakeTvSay?: (m: Record<string, unknown>) => void }).__fakeTvSay = (m) => messageListeners.forEach((fn) => fn(m));
/** Phones only (cast.native.ts): the preview notes them where the capture scripts can read them. */
export function noteCast(what: string, detail: string) {
  if (!enabled) return;
  const g = globalThis as { __castNotes?: string[] };
  (g.__castNotes ??= []).push(`${what}: ${detail}`);
}
/**
 * Phones only. In the preview the capture scripts can stand in for the TV app: what the app asks is kept
 * in __fakeTvAsked, and __fakeTvAnswer (if a script set one) gives the TV app's reply, a moment later.
 */
export async function sendCastMessage(message: Record<string, unknown>): Promise<boolean> {
  if (!enabled) return false;
  const g = globalThis as { __fakeTvAsked?: Record<string, unknown>[]; __fakeTvAnswer?: (m: Record<string, unknown>) => Record<string, unknown> | null };
  (g.__fakeTvAsked ??= []).push(message);
  const reply = g.__fakeTvAnswer?.(message);
  if (reply) setTimeout(() => messageListeners.forEach((fn) => fn(reply)), 100);
  return !!g.__fakeTvAnswer;
}
/** Phones only: the pretend TV's session is never the TV app's. */
export function castSessionIsVideo(): boolean {
  return false;
}
export async function recastForMusic(): Promise<boolean> {
  return false;
}
export function castNeedsVideoSession(): boolean {
  return false;
}
export async function recastForVideo(): Promise<boolean> {
  return false;
}

export async function startCastDiscovery(): Promise<void> {
  // The pretend TV is always 'found'.
}

/** The pretend TV never carries a session over from before the page loaded. */
export function castSessionStartedHere(): boolean {
  return true;
}

/** Disconnects; the pretend TV has nothing to keep playing without us. */
export function leaveCasting(): Promise<void> {
  return endCasting();
}

export async function endCasting(): Promise<void> {
  clearInterval(ticker);
  tv.setState({ connected: false, status: null, position: 0, textTracks: [], queue: [], repeat: 'off' });
}

/** Stands in for Google's button: a tap connects to (or disconnects from) the pretend TV. */
export function CastButton({ tint, size }: { tint: string; size: number }) {
  const connected = tv((s) => s.connected);
  return createElement(
    Pressable,
    {
      accessibilityRole: 'button',
      accessibilityLabel: connected ? `Casting to ${DEVICE.name}` : 'Cast',
      style: { width: size, height: size, alignItems: 'center', justifyContent: 'center' },
      onPress: () => (connected ? endCasting() : tv.setState({ connected: true })),
    },
    createElement(MaterialIcons, { name: connected ? 'cast-connected' : 'cast', size: 24, color: tint }),
  );
}
