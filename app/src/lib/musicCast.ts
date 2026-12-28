// Music on a Cast device (DESIGN.md §2 "Casting music (Now Playing)").
//
// The phone's queue (player.ts) stays in charge. The TV holds a window of it: the current song and up to
// WINDOW songs after it, loaded with loadMedia(queueData) and topped up with queueInsertItems as it moves
// on. The receiver can't remove or reorder items (react-native-google-cast 4.9 has no queueRemove /
// queueReorder), so an edit that only adds songs is inserted in place, and anything else (a removal, a
// reorder, shuffle, repeat one) reloads the window at the TV's current moment, a short gap in the sound.
//
// Each song keeps its own PlaySessionId. Like on the phone, a song counts (Jellyfin gets "start") only after
// 30 s of real listening, or at its natural end if shorter (playCount.ts); the phone's listening of the song
// carries over to the TV and back, so 20 s there and 10 s here make one play. Once it counts: "progress"
// every 10 s and when play/pause changes, with the TV's position; "stopped" with its own last position (its
// length if it ended) when the TV moves on or casting ends. A song left before it counts sends nothing. While casting the phone's own player is paused and off the
// lock screen; when casting ends it comes back at the same song and moment, paused.
//
// The phone's time follows the TV about once a second: the TV's reported position when it comes, moved
// on by a clock in between (castFeed.ts says why the reports alone can stop). A load the TV never
// confirms (no playing within CAST_CONFIRM_MS, or a command it never answers) counts as failed: the
// music comes back to the phone and the Cast session ends, so the phone is never left on "Moving to…".
//
// <CastBridge /> (mounted once, in the root layout) feeds this module, videoCast.ts and castFeed.ts the
// Cast hooks.
import { usePathname } from 'expo-router';
import { useEffect } from 'react';
import { AccessibilityInfo, Alert, AppState } from 'react-native';
import { create } from 'zustand';
import { castSessionIsVideo, castSessionStartedHere, endCasting, leaveCasting, recastForMusic, useCastClient, useCastDevice, useCastPosition, useCastStatus } from './cast';
import { CAST_CONFIRM_MS, tvClock, useCastFeed, withTimeout } from './castFeed';
import { castStartAt, trustTvPosition } from './castRules';
import { asCastVideoData, type CastClient, type CastQueueItem, type CastStatus } from './castTypes';
import { authHeader, castBaseUrl, onCastBase, reportPlayback } from './jellyfin';
import { tvAppClient, useTvApp } from './musicCastTvApp';
import { castBridge, usePlayer, type QueueEntry } from './player';
import { SongPlay } from './playCount';
import { currentSession } from './session';
import { adoptResumed, onVideoCastClient, onVideoCastPosition, onVideoCastStatus, stopForMusic, useVideoCast } from './videoCast';

/** Songs after the current one that the TV holds. */
// About 1.5 hours of songs: iOS stops the app while the phone is locked (it plays nothing itself while
// casting), so the TV needs enough queued to keep going until the app is opened again.
const WINDOW = 25;
/** Seconds before a song is due that the TV may start loading it. */
const PRELOAD = 15;
const KIND = 'twuanflix-music';

interface MusicCastState {
  /** The name of the device the music plays on, or null while it plays on the phone. */
  device: string | null;
  /** The TV has played our queue since the music moved there (the header says "Playing on" from then). */
  live: boolean;
  /** The queue is moving to the TV, or back to this phone (the spinner says so). */
  moving: 'to' | 'back' | null;
}
export const useMusicCast = create<MusicCastState>(() => ({ device: null, live: false, moving: null }));
/** "Living Room TV" while the music is cast, else null. */
/** The device music is playing on, once the TV is actually playing (null while moving or not casting). */
export const useMusicCastDevice = () => useMusicCast((s) => (s.live ? s.device : null));

// ---------- Which file the TV gets ----------

/** The parts of a MediaSourceInfo (GET /Items?Fields=MediaSources) that decide the cast URL. */
interface AudioSource {
  Id?: string;
  Path?: string;
  Container?: string;
  MediaStreams?: { Type?: string; Codec?: string; SampleRate?: number; BitDepth?: number }[];
}

/** Original files the Default Media Receiver plays as they are: extension → codecs, MIME type. Never ALAC. */
const CAST_DIRECT: Record<string, { codecs: string[]; mime: string }> = {
  mp3: { codecs: ['mp3'], mime: 'audio/mpeg' },
  m4a: { codecs: ['aac'], mime: 'audio/mp4' },
  m4b: { codecs: ['aac'], mime: 'audio/mp4' },
  mp4: { codecs: ['aac'], mime: 'audio/mp4' },
  aac: { codecs: ['aac'], mime: 'audio/aac' },
  flac: { codecs: ['flac'], mime: 'audio/flac' },
  ogg: { codecs: ['opus', 'vorbis'], mime: 'audio/ogg' },
  oga: { codecs: ['opus', 'vorbis'], mime: 'audio/ogg' },
  opus: { codecs: ['opus'], mime: 'audio/ogg' },
  webm: { codecs: ['opus', 'vorbis'], mime: 'audio/webm' },
  webma: { codecs: ['opus', 'vorbis'], mime: 'audio/webm' },
};

/**
 * The URL the TV streams a song from, at full quality: the original file when the receiver plays it
 * (mp3, AAC, FLAC up to 96 kHz / 24-bit, Ogg/WebM Opus or Vorbis), otherwise Jellyfin's universal
 * endpoint, which sends a direct stream of those or an MP3 transcode. The TV has no headers, so the
 * token rides in ApiKey= (10.9-12.2).
 */
export function castAudioUrl(itemId: string, playSessionId: string, source?: AudioSource, base?: string): { url: string; contentType: string; direct: boolean } {
  const { jellyfinUrl: signedIn, userId, token, deviceId } = currentSession();
  // castBaseUrl(): the address TVs on the home network reach (server's castUrl), else the signed-in one.
  const jellyfinUrl = base ?? signedIn;
  const audio = source?.MediaStreams?.find((s) => s.Type === 'Audio');
  const codec = audio?.Codec?.toLowerCase() ?? '';
  const ext = (source?.Path?.match(/\.([a-z0-9]+)$/i)?.[1] ?? source?.Container?.split(',')[0] ?? '').toLowerCase();
  const fmt = CAST_DIRECT[ext];
  const hiRes = codec === 'flac' && ((audio?.SampleRate ?? 0) > 96_000 || (audio?.BitDepth ?? 0) > 24);
  if (source && fmt && fmt.codecs.includes(codec) && !hiRes) {
    const qs = new URLSearchParams({ static: 'true', PlaySessionId: playSessionId, DeviceId: deviceId, ApiKey: token });
    if (source.Id) qs.set('MediaSourceId', source.Id);
    return { url: `${jellyfinUrl}/Audio/${itemId}/stream?${qs}`, contentType: fmt.mime, direct: true };
  }
  const qs = new URLSearchParams({
    UserId: userId,
    DeviceId: deviceId,
    PlaySessionId: playSessionId,
    MaxStreamingBitrate: '999999999',
    Container: 'mp3,m4a|aac,flac,ogg|opus,ogg|vorbis,webm|opus',
    TranscodingContainer: 'mp3',
    TranscodingProtocol: 'http',
    AudioCodec: 'mp3',
    // Universal passes this straight to ffmpeg as -ar when it transcodes. 10.9-10.11 snap it to 48000,
    // but 12.2 passes it through as is, and libmp3lame refuses 96000 (the transcode fails), so 48000.
    // FLAC up to 96 kHz is sent as the original above; what reaches here (ALAC, WAV, FLAC over 96 kHz,
    // unknown files) is transcoded at 48 kHz.
    MaxAudioSampleRate: '48000',
    MaxAudioBitDepth: '24',
    ApiKey: token,
  });
  return { url: `${jellyfinUrl}/Audio/${itemId}/universal?${qs}`, contentType: 'audio/mpeg', direct: false };
}

/** The song's artwork at 800 px for the TV (image URLs need no token). */
function castImage(e: QueueEntry, base: string): { url: string }[] {
  const m = onCastBase(e.imageUrl, base)?.match(/^(.*\/Items\/[^/?]+\/Images\/Primary)(?:\?.*?\btag=([^&]+))?/);
  if (!m) return [];
  return [{ url: `${m[1]}?maxWidth=800${m[2] ? `&tag=${m[2]}` : ''}` }];
}

const normId = (id: string) => id.replace(/-/g, '').toLowerCase();
/** MediaSources by song id; a song's files rarely change while the app is open. */
const sources = new Map<string, AudioSource | null>();

/** Looks up the files of songs not seen yet (one request per 50). A failure just means the universal URL. */
async function fetchSources(itemIds: string[]) {
  const missing = [...new Set(itemIds.filter((id) => !sources.has(normId(id))))];
  const { jellyfinUrl, userId, token } = currentSession();
  for (let i = 0; i < missing.length; i += 50) {
    const chunk = missing.slice(i, i + 50);
    try {
      const qs = new URLSearchParams({ userId, Ids: chunk.join(','), Fields: 'MediaSources', EnableImages: 'false', EnableUserData: 'false' });
      const res = await fetch(`${jellyfinUrl}/Items?${qs}`, { headers: { Authorization: authHeader(token), Accept: 'application/json' } });
      if (!res.ok) continue;
      const body = (await res.json()) as { Items?: { Id: string; MediaSources?: AudioSource[] }[] };
      for (const it of body.Items ?? []) sources.set(normId(it.Id), it.MediaSources?.find((s) => !s.Id || normId(s.Id) === normId(it.Id)) ?? it.MediaSources?.[0] ?? null);
    } catch {
      // Offline or server down: these songs get the universal URL (and the TV will say if it can't play).
    }
  }
}

async function castItems(entries: QueueEntry[]): Promise<CastQueueItem[]> {
  const [, base] = await Promise.all([fetchSources(entries.map((e) => e.id)), castBaseUrl()]);
  return entries.map((e) => {
    const src = castAudioUrl(e.id, e.playSessionId, sources.get(normId(e.id)) ?? undefined, base);
    direct.set(e.uid, src.direct);
    return {
      url: src.url,
      contentType: src.contentType,
      duration: e.duration,
      preloadTime: PRELOAD,
      metadata: { type: 'musicTrack', title: e.name, artist: e.artist, albumTitle: e.album, albumArtist: e.albumArtist, images: castImage(e, base) },
      customData: { kind: KIND, uid: e.uid, itemId: e.id, playSessionId: e.playSessionId },
    };
  });
}
/** Whether the TV got the original file (for the dashboard's play method). */
const direct = new Map<string, boolean>();

// ---------- State ----------

let client: CastClient | null = null;
let deviceName: string | null = null;
let videoOpen = false;
/** Video players on screen or under another screen (the TV picker opens over the player). */
let videoPlayers = 0;
/**
 * The video player says when it opens and closes. The path alone isn't enough: the TV picker is a screen
 * of its own over the player, so a TV picked there connected while the path wasn't the player's, and the
 * music queue was sent to the TV along with the video (owner's Shield, 2026-12-27).
 */
export function videoPlayerOpen(open: boolean) {
  videoPlayers = Math.max(0, videoPlayers + (open ? 1 : -1));
  // CastBridge sets it again from the path on its next render.
  videoOpen = open || videoPlayers > 0;
}
/** The music is on the TV. */
let active = false;
/** Loads in flight: the TV's status describes the old queue until they land. */
let busy = 0;
/** Our queue has played on the TV since the last load (until then an idle TV means "not yet"). */
let seen = false;
/** The last load was sent paused (the phone was paused): the TV holding it paused is the music having arrived. */
let loadedPaused = false;
/** The TV played the queue to its end and stopped; the next play starts it again. */
let ended = false;
/** The TV's positions count once they're near where the last load started (it can still report the old song's). */
let positionOk = false;
let loadedAt = 0;
/** When the TV first played the last load (0 until it has): see trustTvPosition. */
let playingSince = 0;
/** The receiver's item before the last load: statuses still about it are from the old queue. */
let staleItemId: number | undefined;
let status: CastStatus | null = null;
/** The uids the TV will play, in its order, from the current song (played ones are dropped). */
let tvOrder: string[] = [];
/** Every uid the TV has been given since the last load (its status may still name a played one). */
let tvKnown = new Set<string>();
/** The phone was playing when the music moved over (decides whether it carries on if the TV fails). */
let wasPlaying = false;
/** The TV's clock for the current song (see castFeed.ts), read once a second while casting. */
const clock = tvClock();
let ticker: ReturnType<typeof setInterval> | undefined;
/** Armed by each load until the TV plays it: if it never does, the load failed. */
let confirmTimer: ReturnType<typeof setTimeout> | undefined;
function armConfirm() {
  clearTimeout(confirmTimer);
  confirmTimer = setTimeout(function check() {
    if (!active || seen) return;
    // iOS holds the TV's statuses while the app is in the background: wait until it's in front again.
    if (AppState.currentState !== 'active') {
      confirmTimer = setTimeout(check, 5_000);
      return;
    }
    failed();
  }, CAST_CONFIRM_MS);
}

// Jellyfin reporting for the TV's song: its listening and play count (playCount.ts).
let tvPlay: SongPlay<QueueEntry> | null = null;
let lastPaused: boolean | null = null;

const tvName = () => deviceName ?? 'your TV';
const ours = (s: CastStatus | null) => s?.customData?.kind === KIND && typeof s.customData.uid === 'string' && tvKnown.has(s.customData.uid);
const playMethod = (e: QueueEntry) => (direct.get(e.uid) ? ('DirectPlay' as const) : undefined);

/** How the TV's songs are reported to Jellyfin (the play method says whether the TV got the original file). */
function tvSender(e: QueueEntry) {
  return (event: 'start' | 'progress' | 'stopped', positionSeconds: number, isPaused: boolean) =>
    reportPlayback(event, { itemId: e.id, positionSeconds, isPaused, playSessionId: e.playSessionId, playMethod: playMethod(e) });
}
/** The TV's listening of `e` (continuing the phone's when it's the same song). */
function adopt(p: SongPlay<QueueEntry>): SongPlay<QueueEntry> {
  p.send = tvSender(p.entry);
  return p;
}
/** The TV's song is over: "stopped" at its own last moment (or its length if it ended), if it counted. */
function finishPlay(natural?: boolean) {
  const p = tvPlay;
  tvPlay = null;
  p?.finish(natural);
}

/** The songs after `index` in play order: the rest of the queue, then (repeat all) from the top. */
function upcoming(index: number): QueueEntry[] {
  const { queue, repeat } = usePlayer.getState();
  if (repeat === 'single') return [];
  return [...queue.slice(index + 1), ...(repeat === 'all' ? queue.slice(0, index) : [])];
}
const repeatMode = (): 'off' | 'single' => {
  const { queue, repeat } = usePlayer.getState();
  return repeat === 'single' || (repeat === 'all' && queue.length === 1) ? 'single' : 'off';
};

// ---------- Loading the TV ----------

function whenActive(): Promise<void> {
  if (AppState.currentState === 'active') return Promise.resolve();
  return new Promise((resolve) => {
    const sub = AppState.addEventListener('change', (st) => {
      if (st === 'active') {
        sub.remove();
        resolve();
      }
    });
  });
}
// Back in front while casting: catch the TV's queue up with the phone's.
AppState.addEventListener('change', (st) => {
  if (st === 'active' && active) scheduleSync(0);
});

/**
 * Loads the window from queue[index], `startTime` seconds in, playing unless `autoplay` is false (the
 * phone was paused when the music moved over). False if it didn't happen (and the failure was handled).
 */
async function load(index: number, startTime: number, autoplay = true): Promise<boolean> {
  // Commands to a suspended (backgrounded) session fail; wait until the app is in front again.
  await whenActive();
  const c = client;
  const { queue } = usePlayer.getState();
  const first = queue[index];
  if (!c || !first) return false;
  const entries = [first, ...upcoming(index).slice(0, WINDOW)];
  busy++;
  staleItemId = status?.currentItemId;
  try {
    const items = await castItems(entries);
    if (client !== c || !active) return false;
    seen = false;
    loadedPaused = !autoplay;
    ended = false;
    positionOk = false;
    playingSince = 0;
    loadedAt = startTime;
    clock.set(startTime);
    clock.setPlaying(false);
    tvOrder = entries.map((e) => e.uid);
    tvKnown = new Set(tvOrder);
    armConfirm();
    // A load the receiver never answers counts as failed too.
    await withTimeout(c.loadQueue({ items, startIndex: 0, startTime, autoplay, repeat: repeatMode() }), CAST_CONFIRM_MS);
    return true;
  } catch {
    if (client === c && active) failed();
    return false;
  } finally {
    busy--;
  }
}

/** The TV couldn't play it: the phone carries on, and the TV disconnects. */
function failed() {
  if (!active) return;
  clearTimeout(confirmTimer);
  const name = tvName();
  const play = seen || wasPlaying;
  backToPhone(play);
  Alert.alert(`Couldn't play on ${name}`, 'Try again, or listen on this phone.');
  endCasting().catch(() => undefined);
}

/** A switch from a video session to a music one is under way (start); the songs then play, whatever the phone's player says. */
let switching = false;
let playAfterSwitch = false;
/**
 * Moves the music to the TV from the current song, `startTime` seconds in (also restarts a new queue there).
 * `play`: the person asked for music just now (chose songs, a song in the queue, or pressed play), so it
 * plays whatever the phone's player says. Without it (the TV was just connected) a paused phone stays paused.
 */
async function start(startTime: number, play = false) {
  if (!client) return;
  const { queue, index, playing } = usePlayer.getState();
  const entry = queue[index];
  if (!entry) return;
  // Paused on the phone when it moved over: it waits on the TV, paused at the same moment (owner, 2026-12-26).
  // A new queue started while already on the TV plays, as before. So does one started while connected
  // with no music there: after a video on the TV the phone's own player is paused (the video paused it),
  // and a Daily Mix chosen then arrived on the TV paused and sat there (owner's Shield, 2026-12-27).
  const autoplay = active || playing || play || playAfterSwitch;
  playAfterSwitch = false;
  if (!active && castSessionIsVideo() && useTvApp.getState().kind === 'page' && !useTvApp.getState().sure) {
    // Asked for the TV app, and nothing on the TV said what it is: an older TV app, which takes no music
    // (a current one takes it as messages, musicCastTvApp.ts; the page says it is the page). Connect
    // again for the receiver page. The new session's client starts the songs (autoStart).
    if (switching) return;
    switching = true;
    stopForMusic();
    const name = tvName();
    useMusicCast.setState({ device: name, live: false, moving: 'to' });
    const ok = await recastForMusic().catch(() => false);
    switching = false;
    if (ok) playAfterSwitch = true;
    else {
      useMusicCast.setState({ device: null, live: false, moving: null });
      Alert.alert(`Couldn't play on ${name}`, 'Try again, or listen on this phone.');
    }
    return;
  }
  if (!active) {
    // A video left playing on the TV (player closed) stops first.
    stopForMusic();
    active = true;
    wasPlaying = playing || play;
    // The phone's song carries on there under the same PlaySessionId, its listening so far included.
    const phoneSong = castBridge.handOff();
    // Another song (a new queue started on the TV): it stops at its own last moment, not the new song's.
    if (phoneSong && phoneSong.uid !== entry.uid) phoneSong.finish();
    tvPlay = phoneSong?.uid === entry.uid ? adopt(phoneSong) : null;
    tvPlay?.seekTo(startTime, Date.now());
    lastPaused = null;
    clearInterval(keepAlive);
    keepAlive = setInterval(keepSessionAlive, 60_000);
    clearInterval(ticker);
    ticker = setInterval(tick, 1000);
    useMusicCast.setState({ device: tvName(), live: false, moving: 'to' });
  } else wasPlaying = true;
  castBridge.show({ playing: false, buffering: true, position: startTime, duration: entry.duration });
  if ((await load(index, startTime, autoplay)) && tvPlay?.uid === entry.uid && tvPlay.counted) tvPlay.progress(startTime, !autoplay, Date.now());
}

/** Casting ended (disconnected, or something else took the TV): the music comes back to the phone. */
function backToPhone(play = false) {
  if (!active) return;
  active = false;
  clearTimeout(syncTimer);
  clearInterval(keepAlive);
  clearInterval(ticker);
  clearTimeout(confirmTimer);
  const { queue, index, position } = usePlayer.getState();
  // The song carries on here under the same Jellyfin session and listening (a new "start" would count it twice).
  const keep = tvPlay?.uid === queue[index]?.uid ? tvPlay : null;
  if (keep) tvPlay = null;
  else finishPlay();
  tvOrder = [];
  tvKnown = new Set();
  status = null;
  useMusicCast.setState({ device: null, live: false, moving: 'back' });
  castBridge.takeBack(index, position, play, keep);
  // "Moving back to this phone" until the phone has the song at that moment (at most 2 s).
  const until = Date.now() + 2000;
  const done = setInterval(() => {
    if (active || !castBridge.restoring() || Date.now() > until) {
      clearInterval(done);
      if (useMusicCast.getState().moving === 'back') useMusicCast.setState({ moving: null });
    }
  }, 100);
  AccessibilityInfo.announceForAccessibility('Playing on this phone');
}

/** Jellyfin closes a session it hasn't heard from in a while: while the TV is paused, say so every 4 min. */
let keepAlive: ReturnType<typeof setInterval> | undefined;
function keepSessionAlive() {
  if (!active || !tvPlay?.counted || status?.playerState !== 'paused' || Date.now() - tvPlay.lastReportAt < 240_000) return;
  tvPlay.progress(tvPlay.position, true, Date.now());
}

// ---------- Keeping the TV's queue in step with the phone's ----------

let syncTimer: ReturnType<typeof setTimeout> | undefined;
let syncing: Promise<void> = Promise.resolve();
/** Edits often come in bursts (shuffle, then a smoother order): one sync after they settle. */
function scheduleSync(delay = 400) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncing = syncing.then(sync).catch(() => undefined);
  }, delay);
}

/** Reloads the window at the TV's current moment (an edit the TV's queue can't follow in place). */
function reload() {
  const { index, position } = usePlayer.getState();
  return load(index, position).then(() => undefined);
}

async function sync() {
  const c = client;
  if (!active || !c || ended || AppState.currentState !== 'active') return;
  if (busy) return scheduleSync();
  const { queue, index } = usePlayer.getState();
  const cur = queue[index];
  const s = status;
  // The TV hasn't caught up with the phone's song yet; its next status brings us back here.
  if (!cur || !s || !ours(s) || s.customData?.uid !== cur.uid) return;
  if ((s.repeatMode === 'single') !== (repeatMode() === 'single')) return reload();
  if (repeatMode() === 'single') return;

  const at = tvOrder.indexOf(cur.uid);
  // The TV went back to a song it had already played (its own controls): start the window afresh.
  if (at < 0) return reload();
  const after = tvOrder.slice(at + 1);
  const want = upcoming(index);
  // What the TV will play next must still come in the phone's order, with songs only added in between.
  const groups: { before: string | null; entries: QueueEntry[] }[] = [];
  let j = 0;
  let pending: QueueEntry[] = [];
  for (let k = 0; k < want.length; k++) {
    const e = want[k];
    if (j < after.length && e.uid === after[j]) {
      if (pending.length) groups.push({ before: e.uid, entries: pending });
      pending = [];
      j++;
    } else if (j < after.length || k < WINDOW) pending.push(e);
    else break;
  }
  if (j < after.length) return reload();
  if (pending.length) groups.push({ before: null, entries: pending });
  if (!groups.length) return;

  // After the current item: with repeat all, the TV still holds played copies of the same songs before it.
  const items = s.queueItems ?? [];
  const from = items.findIndex((q) => q.itemId === s.currentItemId) + 1;
  const itemIdOf = (uid: string) => items.slice(from).find((q) => q.customData?.uid === uid)?.itemId;
  for (const g of groups) {
    const before = g.before === null ? null : itemIdOf(g.before);
    // The receiver didn't list that item: it can't be inserted before, so load the window afresh.
    if (before === undefined) return reload();
    const add = await castItems(g.entries);
    if (client !== c || !active || busy) return scheduleSync();
    try {
      await c.insertItems(add, before);
    } catch {
      return reload();
    }
    tvOrder.splice(g.before === null ? tvOrder.length : tvOrder.indexOf(g.before), 0, ...g.entries.map((e) => e.uid));
    g.entries.forEach((e) => tvKnown.add(e.uid));
  }
}

// ---------- Following the TV ----------

function onStatus(s: CastStatus | null) {
  if (!active || busy || !s) return;
  if (staleItemId !== undefined && s.currentItemId === staleItemId) return;
  status = s;
  if (!ours(s)) {
    // Something else plays there now (a video from this app, or another phone): the music comes back here.
    if (seen) backToPhone();
    // The receiver gave up on our queue and dropped it (an error with no media left): the load failed.
    else if (s.playerState === 'idle' && (s.idleReason === 'error' || !s.customData)) failed();
    return;
  }
  const st = s.playerState;
  clock.setPlaying(st === 'playing');
  if (st === 'idle') {
    if (s.idleReason === 'error') return failed();
    if (!seen) return;
    if (s.idleReason === 'finished') {
      // The TV ran out of songs. If the phone has more (it couldn't top the TV up in time, e.g. while
      // iOS had the app suspended), carry on from the next one.
      const { queue } = usePlayer.getState();
      const at = queue.findIndex((e) => e.uid === s.customData?.uid);
      const next = at >= 0 ? upcoming(at)[0] : undefined;
      if (next) return jump(queue.indexOf(next));
      // The end of the queue (repeat off): like the phone, it stops there.
      ended = true;
      finishPlay(true);
      castBridge.show({ playing: false, buffering: false });
    } else if (s.idleReason === 'cancelled') {
      // Stopped from the TV's own controls (or Google Home): disconnect, which brings the music back.
      endCasting().catch(() => undefined);
    }
    return;
  }
  if (!st) return;
  if (!seen && st === 'playing') AccessibilityInfo.announceForAccessibility(`Playing on ${tvName()}`);
  if (st === 'playing' && !playingSince) playingSince = Date.now();
  if (st === 'playing' || st === 'paused') {
    seen = true;
    clearTimeout(confirmTimer);
  }
  if ((st === 'playing' || (st === 'paused' && loadedPaused)) && !useMusicCast.getState().live) useMusicCast.setState({ live: true, moving: null });

  const { queue, index } = usePlayer.getState();
  const uid = s.customData?.uid as string;
  // Songs the TV has finished drop out of what it will play.
  const atTv = tvOrder.indexOf(uid);
  if (atTv > 0) tvOrder = tvOrder.slice(atTv);
  const i = queue.findIndex((e) => e.uid === uid);
  const entry = queue[i];
  if (entry && i !== index) {
    // The TV moved on to another song: its clock starts again at 0.
    clock.set(0);
    castBridge.show({ index: i, position: 0, duration: entry.duration });
  }
  if (entry && tvPlay?.uid !== uid && (st === 'playing' || st === 'paused')) {
    // A new song on the TV: the last one stopped where the TV left it (its length if it ended); this one
    // is reported once it has played 30 s.
    finishPlay();
    tvPlay = new SongPlay(entry, tvSender(entry));
    lastPaused = st === 'paused';
    scheduleSync(0);
  }
  castBridge.show({ playing: st === 'playing', buffering: st === 'buffering' || st === 'loading' });
  const paused = st === 'paused';
  if (tvPlay?.counted && st !== 'buffering' && st !== 'loading' && lastPaused !== null && paused !== lastPaused) {
    tvPlay.progress(tvPlay.position, paused, Date.now());
  }
  if (st !== 'buffering' && st !== 'loading') lastPaused = paused;
}

/** The TV reported where it is. */
function onPosition(pos: number | null) {
  if (!active || busy || !seen || pos === null || !ours(status)) return;
  if (!positionOk && !trustTvPosition(pos, loadedAt, playingSince ? Date.now() - playingSince : 0)) return;
  positionOk = true;
  clock.set(pos);
  follow(pos);
}

/** Once a second while the TV plays: where its clock says it is (between, or without, its reports). */
function tick() {
  if (!active || busy || !seen || !ours(status) || status?.playerState !== 'playing') return;
  const { duration } = usePlayer.getState();
  const pos = clock.now();
  follow(duration > 0 ? Math.min(pos, duration) : pos);
}

/** Shows the TV's position on the phone (Now Playing, the mini player), counts the listening and keeps Jellyfin's place current. */
function follow(pos: number) {
  castBridge.show({ position: pos });
  const p = tvPlay;
  if (!p || status?.customData?.uid !== p.uid) return;
  const now = Date.now();
  p.observe(pos, status?.playerState === 'playing', now, repeatMode() === 'single');
  if (p.progressDue(now)) p.progress(pos, status?.playerState === 'paused', now);
}

function onClient(c: CastClient | null, device: string | null) {
  deviceName = device;
  if (active && device) useMusicCast.setState({ device });
  if (c === client) {
    // The device's details arrive a moment after the session: start then (see below).
    if (c && device && !active && pendingStart) {
      pendingStart = false;
      autoStart();
    }
    return;
  }
  if (!c) {
    client = null;
    backToPhone();
    return;
  }
  const fresh = !client;
  if (active) backToPhone();
  client = c;
  // Connected from Now Playing (or anywhere but the video player): the queue moves to the TV.
  if (fresh) {
    if (device) autoStart();
    else pendingStart = true;
  }
}
let pendingStart = false;
function autoStart() {
  // Never over a video still playing on the TV (videoCast follows it; music starts there only when played).
  if (videoOpen || active || !client || useVideoCast.getState().video) return;
  const { queue, index, position } = usePlayer.getState();
  const entry = queue[index];
  if (!entry) return;
  // A song in its last moments isn't sent with a start time at its end (the TV would play it from the
  // top while the phone sat at the end): the next song starts on the TV instead (castRules.ts).
  const next = upcoming(index)[0];
  const at = castStartAt(position, entry.duration, !!next);
  if (at.next && next) castBridge.show({ index: queue.indexOf(next), position: 0, duration: next.duration });
  else if (at.startTime !== position) castBridge.show({ position: at.startTime });
  start(at.startTime);
}

// ---------- Hooked into player.ts ----------

castBridge.register({
  active: () => active,
  ready: () => !!client && !!deviceName && !videoOpen,
  // The player calls this when the person starts music while a TV is connected: it plays.
  start: (startTime) => void start(startTime, true),
  toggle() {
    const { playing, index } = usePlayer.getState();
    if (ended) return void load(index, 0);
    if (busy) return;
    castBridge.show({ playing: !playing });
    (playing ? client?.pause() : client?.play())?.catch(() => undefined);
  },
  pause() {
    if (usePlayer.getState().playing) {
      castBridge.show({ playing: false });
      client?.pause().catch(() => undefined);
    }
  },
  next() {
    const { queue, index } = usePlayer.getState();
    const target = upcoming(index)[0] ?? (usePlayer.getState().repeat === 'single' ? queue[index + 1] : undefined);
    if (!target) return;
    const i = queue.indexOf(target);
    const tvNext = tvOrder[tvOrder.indexOf(queue[index]?.uid ?? '') + 1];
    if (!ended && !busy && repeatMode() === 'off' && tvNext === target.uid && ours(status)) client?.next().catch(() => jump(i));
    else jump(i);
  },
  previous() {
    const { index, position } = usePlayer.getState();
    if (position > 3 || index === 0) {
      castBridge.show({ position: 0 });
      if (ended) return void load(index, 0);
      tvPlay?.seekTo(0, Date.now());
      clock.set(0);
      client?.seek(0).catch(() => undefined);
    } else jump(index - 1);
  },
  seek(seconds) {
    if (ended) return void load(usePlayer.getState().index, seconds);
    tvPlay?.seekTo(seconds, Date.now());
    positionOk = true;
    clock.set(seconds);
    client?.seek(seconds).catch(() => undefined);
  },
  skipTo: (i) => jump(i),
  queueChanged: () => scheduleSync(),
  stop() {
    const c = client;
    finishPlay();
    active = false;
    clearInterval(keepAlive);
    clearInterval(ticker);
    clearTimeout(confirmTimer);
    clearTimeout(syncTimer);
    tvOrder = [];
    tvKnown = new Set();
    useMusicCast.setState({ device: null, live: false, moving: null });
    c?.stop().catch(() => undefined);
    endCasting().catch(() => undefined);
  },
});

/** Plays queue[i] on the TV from the start (the TV's queue is loaded afresh from there). */
function jump(i: number) {
  const { queue } = usePlayer.getState();
  if (!queue[i]) return;
  castBridge.show({ index: i, position: 0, duration: queue[i].duration, buffering: true });
  void load(i, 0);
}

/**
 * The one reader of the Cast hooks (castFeed.ts says why there must be only one position reader): feeds
 * this module, the video left on the TV (videoCast.ts) and the video player (useCastFeed). Mounted once,
 * in the root layout; renders nothing. A connection made from the video player is the video's: the music
 * only moves to the TV when connected anywhere else.
 */
export function CastBridge() {
  const c = useCastClient();
  const device = useCastDevice();
  const s = useCastStatus();
  const pos = useCastPosition();
  const path = usePathname();
  useResumeTick((st) => st.n);
  videoOpen = path === '/watch-player' || videoPlayers > 0;
  const name = device?.name ?? null;
  // A session the Cast SDK resumed from before the app was closed stays away from the music and the video
  // (no music moving to the TV, no "Playing on" with nothing playing) until we know what the TV has.
  noticeClient(c);
  const held = c !== null && resumeHold !== 'none';
  const feedClient = held ? null : c;
  // Music waits until the TV has said what it is (musicCastTvApp.ts): the TV app takes the queue as
  // messages and reports back the same way; the receiver page takes Google's media queue. Videos always
  // use the media client.
  const tvKind = useTvApp((st) => st.kind);
  const tvStatus = useTvApp((st) => st.status);
  const tvPosition = useTvApp((st) => st.position);
  const viaTvApp = tvKind === 'tv';
  const musicClient = !feedClient || tvKind === 'unknown' ? null : viaTvApp ? tvAppClient : feedClient;
  const musicStatus = viaTvApp ? tvStatus : s;
  const musicPosition = viaTvApp ? tvPosition : pos;
  useEffect(() => {
    onVideoCastClient(feedClient, name);
  }, [feedClient, name]);
  useEffect(() => {
    onClient(musicClient, name);
  }, [musicClient, name]);
  useEffect(() => {
    resumeStatus = s;
    if (resumeHold === 'waiting' && s) settleResumed();
    if (held) return;
    onVideoCastStatus(s);
  }, [s, held]);
  useEffect(() => {
    if (!held) onStatus(musicStatus);
  }, [musicStatus, held]);
  useEffect(() => {
    useCastFeed.setState({ position: pos });
    if (held) return;
    onVideoCastPosition(pos);
  }, [pos, held]);
  useEffect(() => {
    if (!held) onPosition(musicPosition);
  }, [musicPosition, held]);
  return null;
}

// ---------- A session resumed after a relaunch ----------
// After the app is closed or killed while connected, the Cast SDK resumes the old session by itself when
// the app opens again. What's on the TV then decides (once its status is in, or after RESUME_WAIT_MS):
// - our video playing or paused: videoCast follows it again (the mini player), reporting as before;
// - our music: the phone disconnects and leaves the TV playing (the phone has lost the TV's queue);
// - nothing of ours, or idle: the session ends quietly, so the picker shows "This phone" and the next video
//   or song plays where the person chooses.
// A session started from this app (castSessionStartedHere) is never held.
const RESUME_WAIT_MS = 3_000;
const useResumeTick = create<{ n: number }>(() => ({ n: 0 }));
let resumeHold: 'none' | 'waiting' | 'ending' = 'none';
let resumeSeen = false;
let resumeTimer: ReturnType<typeof setTimeout> | undefined;
let resumeStatus: CastStatus | null = null;

/** Called on every render of CastBridge (idempotent): notices the first session of this app run. */
function noticeClient(c: CastClient | null) {
  if (!c) {
    if (resumeHold !== 'none') {
      clearTimeout(resumeTimer);
      resumeHold = 'none';
    }
    return;
  }
  if (resumeSeen) return;
  resumeSeen = true;
  if (castSessionStartedHere()) return;
  resumeHold = 'waiting';
  resumeTimer = setTimeout(settleResumed, RESUME_WAIT_MS);
}

function settleResumed() {
  if (resumeHold !== 'waiting') return;
  clearTimeout(resumeTimer);
  const st = resumeStatus?.playerState;
  const live = st === 'playing' || st === 'paused' || st === 'buffering';
  const vid = asCastVideoData(resumeStatus?.customData);
  if (live && vid) {
    adoptResumed(vid, useCastFeed.getState().position ?? 0, st === 'paused');
    resumeHold = 'none';
  } else {
    resumeHold = 'ending';
    // Music left playing on the TV carries on without the phone: our queue on the receiver page, or
    // whatever the TV app is playing (it reports no media status; its music came as messages).
    if ((live && resumeStatus?.customData?.kind === KIND) || useTvApp.getState().kind === 'tv') leaveCasting().catch(() => undefined);
    else endCasting().catch(() => undefined);
  }
  useResumeTick.setState((x) => ({ n: x.n + 1 }));
}
