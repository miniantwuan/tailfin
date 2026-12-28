// Google Cast on the phones (react-native-google-cast, set up by its config plugin in app.config.js: with
// our own receiver when the app has a Cast app ID, lib/brand.ts CAST_APP_ID, else the Default Media Receiver). See castTypes.ts; cast.ts is the web preview's stand-in.
import { createElement, useMemo } from 'react';
import { AppState, NativeModules } from 'react-native';
import GoogleCast, {
  CastButton as GoogleCastButton,
  CastState,
  MediaHlsSegmentFormat,
  MediaHlsVideoSegmentFormat,
  MediaPlayerIdleReason,
  MediaPlayerState,
  MediaRepeatMode,
  MediaStreamType,
  useCastDevice as useGoogleCastDevice,
  useCastState,
  useDevices,
  useMediaStatus,
  useRemoteMediaClient,
  useStreamPosition,
  type MediaQueueItem,
  type RemoteMediaClient,
} from 'react-native-google-cast';
import { CAST_APP_ID } from './brand';
import { CAST_CONFIRM_MS } from './castFeed';
import { tvDroppedLoad } from './castRules';
import { CAST_NAMESPACE, castVideoData, type CastClient, type CastDeviceEntry, type CastDeviceInfo, type CastFailSignal, type CastQueueItem, type CastStatus } from './castTypes';
import { reportError } from './crashLog';
import type { CastPlayback } from './jellyfin';

const queueItem = (i: CastQueueItem): MediaQueueItem => ({
  autoplay: true,
  preloadTime: i.preloadTime,
  mediaInfo: {
    contentUrl: i.url,
    contentType: i.contentType,
    streamType: MediaStreamType.BUFFERED,
    streamDuration: i.duration,
    metadata: i.metadata,
    customData: i.customData,
  },
});

/** Only the web preview fakes the AirPlay row; on phones the picker checks the platform. */
export const PREVIEW_AIRPLAY = false;

const keepThroughBackground = { ignoreSessionUpdatesInBackground: true };

// ---------- Cast failure reports ----------
// A video load the TV refuses goes into the automatic error report (crashLog.ts), with what we asked
// for, which signal told us, and whatever the Cast SDK says, so the next failure tells us why. Never a
// URL or token: the report names formats only, and SDK text is stripped of URLs and keys.
// What the SDK exposes (react-native-google-cast 4.9.1): a rejected load rejects with code = the
// GCKError's localizedDescription and message = its localizedFailureReason (iOS RNGCRequest.m), plus
// domain/userInfo from the NSError; MediaStatus only says idleReason ERROR (no detailed error code).
// When the receiver gives up on a stream it may also just drop it: the media status goes null (no media
// session) or idle with no media of ours, or the receiver app closes and the session ends.
const scrub = (v: unknown) =>
  String(v ?? '')
    .replace(/https?:\/\/\S+/gi, '<url>')
    .replace(/(api_?key|token)=[^&\s"]*/gi, '$1=<redacted>')
    .slice(0, 160);

function describeLoad(c: CastPlayback) {
  return [
    `play=${c.playMethod}`,
    `type=${c.contentType}`,
    c.hlsSegmentFormat ? `seg=${c.hlsSegmentFormat}/${c.hlsVideoSegmentFormat}` : undefined,
    c.seekByReload ? 'progressive' : undefined,
    `dur=${Math.round(c.duration)}`,
    `start=${Math.round(c.startTime)}`,
    `offset=${Math.round(c.streamOffset)}`,
    `texts=${c.textTracks.length}`,
    c.activeTextTrackId !== undefined ? 'textOn' : undefined,
  ]
    .filter(Boolean)
    .join(' ');
}

// Our own receiver page (CAST_APP_ID) says why it gave up, on our message channel: Google's error code
// and reason, Shaka's code, the page's version. Kept with its time, and added to the report when recent.
let receiverSaid: { at: number; text: string } | undefined;
const RECEIVER_SAID_MS = 60_000;
interface Channel {
  onMessage: (listener: (message: Record<string, unknown> | string) => void) => void;
  sendMessage: (message: Record<string, unknown> | string) => Promise<void>;
}
// Our message channel on the current session, for whoever talks to the receiver over it (the TV app's
// music: musicCastTvApp.ts). 'open': the channel is up; 'none': this session has none (no Cast app ID, or
// the receiver wouldn't open it); 'closed': the session is over or a new one is starting.
export type CastChannelState = 'open' | 'none' | 'closed';
let channel: Channel | null = null;
const channelListeners = new Set<(state: CastChannelState) => void>();
const messageListeners = new Set<(message: Record<string, unknown>) => void>();
const channelIs = (state: CastChannelState) => channelListeners.forEach((fn) => fn(state));
export function onCastChannel(listener: (state: CastChannelState) => void): () => void {
  channelListeners.add(listener);
  return () => channelListeners.delete(listener);
}
export function onCastMessage(listener: (message: Record<string, unknown>) => void): () => void {
  messageListeners.add(listener);
  return () => messageListeners.delete(listener);
}
/** Sends on our channel; false when there is none or the TV didn't take it. */
export function sendCastMessage(message: Record<string, unknown>): Promise<boolean> {
  const c = channel;
  if (!c) return Promise.resolve(false);
  return c.sendMessage(JSON.stringify(message)).then(
    () => true,
    () => false,
  );
}

function listenToReceiver(session: { addChannel: (namespace: string) => Promise<Channel> }, resumed = false) {
  // The same session picked up again (the phone was locked, or the Wi-Fi dropped): the channel added when
  // it started is still the one registered with it. Adding a second one for the same namespace leaves us
  // holding a channel that can't send, and every command then failed with "Couldn't play on <TV>"
  // (owner's iPhone, 2026-12-27). Say it is open again, so the TV is asked who it is and learns the
  // phone's new sender id.
  if (resumed && channel) return channelIs('open');
  channel = null;
  if (!CAST_APP_ID) return channelIs('none');
  session
    .addChannel(CAST_NAMESPACE)
    .then((c) => {
      c.onMessage((raw) => {
        let m: Record<string, unknown> | undefined;
        try {
          m = typeof raw === 'string' ? JSON.parse(raw) : raw;
        } catch {
          return;
        }
        if (!m || typeof m !== 'object') return;
        if (m.type === 'hello' && m.app === 'tv') receiverIsTvApp = true;
        if (m.type === 'error') receiverSaid = { at: Date.now(), text: `receiver v${scrub(m.v)} code=${scrub(m.code)} reason=${scrub(m.reason)} shaka=${scrub(m.shaka)}` };
        else messageListeners.forEach((fn) => fn(m));
      });
      channel = c;
      channelIs('open');
    })
    .catch(() => channelIs('none'));
}

async function reportCastFailure(signal: CastFailSignal, c: CastPlayback, detail: string, sinceLoadMs: number) {
  // The page's message can come a moment after the status that told us.
  if (CAST_APP_ID) await new Promise((r) => setTimeout(r, 1_000));
  const said = receiverSaid && Date.now() - receiverSaid.at < RECEIVER_SAID_MS ? receiverSaid.text : undefined;
  const device = await GoogleCast.getSessionManager()
    .getCurrentCastSession()
    .then((s) => s?.getCastDevice())
    .catch(() => null);
  const err = new Error(`Cast ${signal} after ${(sinceLoadMs / 1000).toFixed(1)}s: ${detail}`.slice(0, 300));
  err.name = 'CastLoadFailed';
  err.stack = [`model=${scrub(device?.modelName)}`, describeLoad(c), CAST_APP_ID ? `app=${CAST_APP_ID}` : 'app=default', said].filter(Boolean).join('\n');
  reportError(err, 'error').catch(() => undefined);
}

/**
 * A cast that ended in a way worth looking at, though nothing failed to load (the video came back to the
 * phone with no word from the TV). Goes where load failures go: the app's error reports. States and
 * times only.
 */
export function noteCast(what: string, detail: string) {
  const err = new Error(`Cast ${scrub(what)}: ${detail}`.slice(0, 300));
  err.name = 'CastNote';
  err.stack = [CAST_APP_ID ? `app=${CAST_APP_ID}` : 'app=default', `tvApp=${receiverIsTvApp}`].join('\n');
  reportError(err, 'error').catch(() => undefined);
}

// Sessions we end ourselves (endCasting / leaveCasting) aren't the TV giving up.
let endingByUs = false;
// What the next session is asked for (setCastPurpose), and what the current one was started for. A
// session started for video may be with the TV app; an older TV app takes no music (recastForMusic).
let purposeVideo = false;
let sessionForVideo = false;
// The receiver on this session said it is the TV app (its answer to "hello?", musicCastTvApp.ts). That
// is the fact; what the session was asked for is only a guess at it.
let receiverIsTvApp = false;
// A session was started from this app since it launched (the picker or Google's dialog). A session that
// shows up without one was resumed by the Cast SDK from before the app was closed (CastBridge).
let startedThisRun = false;
try {
  const sm = GoogleCast.getSessionManager();
  // (endingByUs is cleared when the next session starts, not when one ends: the watchers' own
  // onSessionEnded handlers must still see it.)
  sm.onSessionStarting(() => {
    startedThisRun = true;
    endingByUs = false;
    receiverIsTvApp = false;
    channel = null;
    channelIs('closed');
  });
  sm.onSessionEnded(() => {
    receiverIsTvApp = false;
    channel = null;
    channelIs('closed');
  });
  sm.onSessionStarted((session) => {
    startedThisRun = true;
    endingByUs = false;
    sessionForVideo = purposeVideo;
    listenToReceiver(session);
  });
  // A session the Cast SDK picked up again (the app was closed and reopened while casting).
  sm.onSessionResumed((session) => listenToReceiver(session, true));
} catch {
  // No native module (tests); nothing to track.
}

/** Whether a Cast session was started from this app since it launched (false: the SDK resumed an old one). */
export function castSessionStartedHere(): boolean {
  return startedThisRun;
}

/**
 * Watches the receiver after a load until it plays or pauses our media. Fails (once: onFail + report)
 * on the receiver's error or another idle reason, our media dropped (null status, or idle / something
 * else once the TV had taken ours), the session ending, or no word for CAST_CONFIRM_MS.
 */
function watchLoad(client: RemoteMediaClient, c: CastPlayback, onFail?: (signal: CastFailSignal) => void) {
  const loadedAt = Date.now();
  let done = false;
  // Set once the TV has taken our load (it resolved, or a status of ours came): from then on, its media
  // going away means it dropped ours. Before, a null or other status is just the TV's previous state.
  let taken = false;
  const finish = () => {
    done = true;
    clearTimeout(timer);
    sub.remove();
    ended.remove();
  };
  const fail = (signal: CastFailSignal, detail: string) => {
    if (done) return;
    finish();
    reportCastFailure(signal, c, detail, Date.now() - loadedAt);
    onFail?.(signal);
  };
  const sub = client.onMediaStatusUpdated((s) => {
    if (done) return;
    const custom = s?.mediaInfo?.customData as { playSessionId?: string } | undefined;
    const mine = custom?.playSessionId === c.playSessionId;
    if (!mine) {
      if (!taken) return;
      // Nothing of ours just after the TV took it isn't a drop yet (castRules.ts tvDroppedLoad): the TV
      // app answers before its player is up. The timer below still catches a TV that never plays it.
      const error = s?.playerState === MediaPlayerState.IDLE && s.idleReason === MediaPlayerIdleReason.ERROR;
      if ((!s || !s.mediaInfo || !custom?.playSessionId) && !tvDroppedLoad(error, Date.now() - loadedAt)) return;
      if (!s) return fail('media-dropped', 'media status gone (no media session)');
      if (!s.mediaInfo || !custom?.playSessionId) return fail('media-dropped', `state=${s.playerState} idleReason=${s.idleReason ?? '-'} no media of ours`);
      return fail('media-replaced', `state=${s.playerState} other media`);
    }
    if (!s) return;
    taken = true;
    if (s.playerState === MediaPlayerState.PLAYING || s.playerState === MediaPlayerState.PAUSED) return finish();
    if (s.playerState === MediaPlayerState.IDLE && s.idleReason === MediaPlayerIdleReason.ERROR) return fail('receiver-error', `idleReason=${s.idleReason}`);
    if (s.playerState === MediaPlayerState.IDLE && s.idleReason) return fail('receiver-idle', `idleReason=${s.idleReason}`);
  });
  const ended = GoogleCast.getSessionManager().onSessionEnded((_session, error) => {
    if (done) return;
    if (endingByUs) return finish();
    fail('session-ended', `session ended${error ? `: ${scrub(error)}` : ''}`);
  });
  const check = () => {
    if (done) return;
    // iOS holds the TV's statuses while the app is in the background: wait until it's in front again.
    if (AppState.currentState !== 'active') {
      timer = setTimeout(check, 5_000);
      return;
    }
    fail('no-answer', `no playing/error status in ${CAST_CONFIRM_MS / 1000}s${taken ? ' (load taken)' : ''}`);
  };
  let timer = setTimeout(check, CAST_CONFIRM_MS);
  return {
    taken: () => {
      taken = true;
    },
    reject: (detail: string) => fail('load-rejected', detail),
  };
}

function wrap(client: RemoteMediaClient): CastClient {
  return {
    async load(c, itemId, onFail) {
      const watch = watchLoad(client, c, onFail);
      // The TV counts in stream time: a progressive transcode starts at c.streamOffset.
      const length = c.duration - c.streamOffset;
      await client
        .loadMedia({
          autoplay: !c.startPaused,
          startTime: Math.max(0, c.startTime - c.streamOffset),
          mediaInfo: {
            contentUrl: c.url,
            contentType: c.contentType,
            streamType: MediaStreamType.BUFFERED,
            // 0 = unknown (no RunTimeTicks): leave it out, the iOS bridge would send 0 as the length.
            ...(length > 0 ? { streamDuration: length } : {}),
            ...(c.hlsSegmentFormat ? { hlsSegmentFormat: c.hlsSegmentFormat === 'FMP4' ? MediaHlsSegmentFormat.FMP4 : MediaHlsSegmentFormat.TS } : {}),
            ...(c.hlsVideoSegmentFormat
              ? { hlsVideoSegmentFormat: c.hlsVideoSegmentFormat === 'FMP4' ? MediaHlsVideoSegmentFormat.FMP4 : MediaHlsVideoSegmentFormat.MPEG2_TS }
              : {}),
            metadata: c.metadata,
            mediaTracks: c.textTracks.map(({ streamIndex: _, ...t }) => t),
            // Enough to pick the video up again if the app is closed and reopened while it plays (CastBridge).
            customData: castVideoData(c, itemId),
          },
        })
        .catch((e: { code?: unknown; message?: unknown; domain?: unknown; userInfo?: unknown }) => {
          const info = e?.userInfo ? ` info=${scrub(JSON.stringify(e.userInfo))}` : '';
          watch.reject(`code=${scrub(e?.code)} msg=${scrub(e?.message)} domain=${scrub(e?.domain)}${info}`);
          throw e;
        });
      watch.taken();
      // A TV that can't switch the track on (the TV app shows its own subtitles) still plays the video.
      if (c.activeTextTrackId !== undefined) await client.setActiveTrackIds([c.activeTextTrackId]).catch(() => undefined);
    },
    play: () => client.play(),
    pause: () => client.pause(),
    seek: (seconds) => client.seek({ position: seconds }),
    setTextTrack: (id) => client.setActiveTrackIds(id === null ? [] : [id]),
    stop: () => client.stop(),
    loadQueue: (q) =>
      client.loadMedia({
        autoplay: q.autoplay,
        queueData: {
          items: q.items.map(queueItem),
          startIndex: q.startIndex,
          startTime: q.startTime,
          repeatMode: q.repeat === 'single' ? MediaRepeatMode.SINGLE : MediaRepeatMode.OFF,
        },
      }),
    insertItems: (items, beforeItemId) => client.queueInsertItems(items.map(queueItem), beforeItemId),
    next: () => client.queueNext(),
    previous: () => client.queuePrev(),
  };
}

/** A Cast device is on the network (or connected), so the Cast button is worth showing. */
export function useCastAvailable(): boolean {
  const state = useCastState();
  return !!state && state !== CastState.NO_DEVICES_AVAILABLE;
}

/** The connected TV's media controls, or null when not casting. Stable while the session lasts. */
export function useCastClient(): CastClient | null {
  // While the app is in the background iOS suspends the Cast session; that isn't the session ending,
  // so keep the client (a null here would bring the music or video back to the phone).
  const client = useRemoteMediaClient(keepThroughBackground);
  return useMemo(() => (client ? wrap(client) : null), [client]);
}

/** Cast "VideoOut". A device that reports no capabilities at all counts as having a screen (better shown than hidden). */
const hasScreen = (caps?: readonly string[]) => !caps?.length || caps.includes('VideoOut');

export function useCastDevice(): CastDeviceInfo | null {
  const d = useGoogleCastDevice(keepThroughBackground);
  return useMemo(() => (d ? { id: d.deviceId, name: d.friendlyName, model: d.modelName, video: hasScreen(d.capabilities) } : null), [d]);
}

/**
 * The Cast devices on the network, for the "Play on TV" picker (DiscoveryManager's list, kept current).
 * Android leaves the connected device out of that list, so it's added back here (first) to be shown checked.
 * iPhones only fill the list once startCastDiscovery has run.
 */
export function useCastDevices(): CastDeviceEntry[] {
  const devices = useDevices();
  const connected = useGoogleCastDevice(keepThroughBackground);
  return useMemo(() => {
    const list = devices.map((d) => ({ id: d.deviceId, name: d.friendlyName, model: d.modelName, video: hasScreen(d.capabilities) }));
    if (connected && !list.some((d) => d.id === connected.deviceId)) {
      list.unshift({ id: connected.deviceId, name: connected.friendlyName, model: connected.modelName, video: hasScreen(connected.capabilities) });
    }
    return list;
  }, [devices, connected]);
}

/** What the TV app's launch check looks for (modules/tailfin-cast-receiver, CastReceiver.kt VIDEO_CREDENTIALS). */
const VIDEO_CREDENTIALS = 'tailfin-video';

/**
 * Says what the next connection is for, before connectCast. Asked with `true` (the picker always does,
 * since 2026-12-26), a TV with the TV app installed and signed in opens the app, which plays videos and
 * music itself; asked with `false`, and on every other Cast device, Google opens our receiver page
 * (recastForMusic uses that for a TV app too old to take music). Only with a Cast app ID, and only once the
 * library patch is in the build (patches/react-native-google-cast: setLaunchCredentialsData); else nothing.
 */
export async function setCastPurpose(video: boolean): Promise<void> {
  if (!CAST_APP_ID) return;
  const context = NativeModules.RNGCCastContext as { setLaunchCredentialsData?: (credentials: string | null) => Promise<unknown> } | undefined;
  if (typeof context?.setLaunchCredentialsData !== 'function') return;
  try {
    await context.setLaunchCredentialsData(video ? VIDEO_CREDENTIALS : null);
    purposeVideo = video;
  } catch {
    // The connection still works; it just goes to the receiver page.
  }
}

/** The current session was started from the video player, so the TV may have opened the TV app for it. */
export function castSessionIsVideo(): boolean {
  return sessionForVideo;
}

/**
 * Music is starting on a session that was started for video, with a TV app from before it took music
 * (a current one says so and gets the queue as messages: musicCastTvApp.ts). That TV app plays only
 * video, and it refused the songs: "Couldn't play on SHIELD" until the person went
 * back to "This phone" and connected again (owner, 2026-12-26). This does that for them: the session
 * ends (the TV app's video stops) and a new one starts on the same TV, asked for music, which opens the
 * receiver page. Resolves false when the TV can't be reached again; the new session's client then starts
 * the music as any fresh connection does (musicCast.ts).
 */
export function recastForMusic(): Promise<boolean> {
  return recast(false);
}

/**
 * A video is starting on a session that wasn't started from the video player (connected from Home or
 * Now Playing, or picked up after the app was reopened), so the TV shows the receiver page. The owner
 * expects a video to open the TV app however the TV was connected (2026-12-26): true when connecting
 * again for video could do that. Never without a Cast app ID or the patched library.
 */
export function castNeedsVideoSession(): boolean {
  const context = NativeModules.RNGCCastContext as { setLaunchCredentialsData?: unknown } | undefined;
  // Already in the TV app (it said so): nothing to connect again for. Without this a video started while
  // music played in the TV app closed and reopened the app on the TV (owner's Shield, 2026-12-27).
  if (receiverIsTvApp) return false;
  return !!CAST_APP_ID && typeof context?.setLaunchCredentialsData === 'function' && !sessionForVideo;
}

/** Ends the session and connects to the same TV again, asked for video (see castNeedsVideoSession). */
export function recastForVideo(): Promise<boolean> {
  return recast(true);
}

async function recast(video: boolean): Promise<boolean> {
  const sm = GoogleCast.getSessionManager();
  const device = await sm
    .getCurrentCastSession()
    .then((s) => s?.getCastDevice())
    .catch(() => null);
  if (!device?.deviceId) return false;
  await setCastPurpose(video);
  // Whatever the library answered: the next session counts as asked for this, so it is never asked twice.
  purposeVideo = video;
  const ended = new Promise<void>((resolve) => {
    const sub = sm.onSessionEnded(() => {
      sub.remove();
      resolve();
    });
    // The event can be missed (the session already going): carry on regardless.
    setTimeout(() => {
      sub.remove();
      resolve();
    }, 3_000);
  });
  endingByUs = true;
  await sm.endCurrentSession(true).catch(() => undefined);
  await ended;
  return sm.startSession(device.deviceId);
}

/**
 * Connects to a Cast device from the picker (SessionManager.startSession). The casting handover in
 * watch-player / musicCast reacts to the session like it did to Google's own dialog. Resolves false when
 * the device has gone from the network.
 */
export function connectCast(deviceId: string): Promise<boolean> {
  return GoogleCast.getSessionManager().startSession(deviceId);
}

export function useCastStatus(): CastStatus | null {
  const s = useMediaStatus();
  return useMemo(() => {
    if (!s) return null;
    const custom = (s.mediaInfo?.customData ?? undefined) as (Record<string, unknown> & { playSessionId?: string }) | undefined;
    return {
      playerState: s.playerState ?? null,
      idleReason: s.idleReason ?? null,
      playSessionId: custom?.playSessionId,
      customData: custom,
      currentItemId: s.currentItemId,
      queueItems: (s.queueItems ?? []).flatMap((q) =>
        q.itemId === undefined ? [] : [{ itemId: q.itemId, customData: (q.customData ?? undefined) as Record<string, unknown> | undefined }],
      ),
      repeatMode: s.queueRepeatMode ?? null,
    };
  }, [s]);
}

/** Seconds into the video on the TV, about every second; null with nothing loaded. */
export function useCastPosition(): number | null {
  return useStreamPosition(1);
}

/**
 * Starts looking for Cast devices. The plugin is set to search only after the first tap on a Cast button
 * (so the local network prompt shows in context), but our button only appears once a device is found:
 * the player calls this when it opens, which breaks that loop. Android searches on its own; harmless there.
 */
export function startCastDiscovery(): Promise<void> {
  return GoogleCast.getDiscoveryManager().startDiscovery();
}

/** Disconnects from the TV and stops what it's playing. */
export function endCasting(): Promise<void> {
  endingByUs = true;
  return GoogleCast.getSessionManager().endCurrentSession(true);
}

/** Disconnects this phone but leaves the TV playing what it has (endCurrentSession without stopping it). */
export function leaveCasting(): Promise<void> {
  endingByUs = true;
  return GoogleCast.getSessionManager().endCurrentSession(false);
}

/** Google's own Cast button: opens the system's device picker (and its "stop casting" dialog). `size` is the tap box (44pt). */
export function CastButton({ tint, size }: { tint: string; size: number }) {
  // Sized to the whole tap box (the glyph stays centred); Google's button speaks its own, stateful label.
  return createElement(GoogleCastButton, { style: { width: size, height: size, tintColor: tint }, tintColor: tint });
}
