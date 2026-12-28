// Resume listening: saves the listening spot (queue, song, moment, shuffle/repeat, where it came from,
// the DJ's place) as it changes, and puts it back, paused, when the app opens again. The rules are in
// resumePlan.ts; the plan and its decisions are in docs/cards/f1-resume-listening.md.
//
// Where it's kept:
// - On this phone (two small files): the whole songs, so the spot shows at once and works offline.
// - On the Twuanflix server (when one is set up): song ids only, so the person's other devices can pick
//   it up. The newest save wins; a phone with changes the server never got sends them first.
//
// What never happens: nothing plays by itself; a queue the person started is never replaced; a phone
// that only shows a restored spot (untouched) saves nothing, so it can't overwrite a newer one.
import { AppState, Platform } from 'react-native';
import * as Device from 'expo-device';
import { djAfter, djReason, restoreDj, DJ_SOURCE } from './dj';
import { music } from './jellyfin';
import { player, toTrack, usePlayer, type Track } from './player';
import { choose, rebuild, saveNeeded, snapshot, toSaved, type LocalMoment, type LocalQueue, type LocalTrack, type SavedMark } from './resumePlan';
import { useSession } from './session';
import { randomId } from './storage';
import { twuanflix, twuanflixConfigured, TwuanflixError } from './twuanflix';

// ---------- This phone's copy ----------

const QUEUE_FILE = 'queue.json';
const MOMENT_FILE = 'moment.json';

interface Store {
  read(name: string): Promise<string | null>;
  write(name: string, text: string): void;
  remove(name: string): void;
}

type FS = typeof import('expo-file-system');
function nativeStore(): Store {
  // Loaded lazily so the web build never touches expo-file-system (as in downloads.ts).
  const fs = require('expo-file-system') as FS;
  const file = (name: string) => {
    const dir = new fs.Directory(fs.Paths.document, 'resume');
    if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
    return new fs.File(dir, name);
  };
  return {
    read: async (name) => {
      const f = file(name);
      return f.exists ? await f.text() : null;
    },
    write: (name, text) => {
      const f = file(name);
      if (!f.exists) f.create();
      f.writeSync(text);
    },
    remove: (name) => {
      const f = file(name);
      if (f.exists) f.delete();
    },
  };
}

function webStore(): Store {
  const key = (name: string) => `twuanflix.resume.${name}`;
  return {
    read: async (name) => globalThis.localStorage?.getItem(key(name)) ?? null,
    write: (name, text) => globalThis.localStorage?.setItem(key(name), text),
    remove: (name) => globalThis.localStorage?.removeItem(key(name)),
  };
}

let storeMade: Store | undefined;
const store = () => (storeMade ??= Platform.OS === 'web' ? webStore() : nativeStore());

async function readLocal(userId: string): Promise<{ queue: LocalQueue; moment: LocalMoment } | null> {
  try {
    const [q, m] = await Promise.all([store().read(QUEUE_FILE), store().read(MOMENT_FILE)]);
    if (!q) return null;
    const queue = JSON.parse(q) as LocalQueue;
    if (queue.v !== 1 || queue.userId !== userId || !Array.isArray(queue.tracks) || !queue.tracks.length) return null;
    const saved = m ? (JSON.parse(m) as LocalMoment) : null;
    // The moment belongs to another queue (the app closed between the two writes): that queue's start.
    const moment = saved && saved.queueId === queue.queueId ? saved : { queueId: queue.queueId, index: 0, position: 0, serverSavedAt: null, unsynced: true };
    if (!queue.tracks[moment.index]) moment.index = 0;
    return { queue, moment };
  } catch (err) {
    console.warn('Resume: could not read the saved spot', err);
    return null;
  }
}

function writeLocal(queue: LocalQueue | null, moment: LocalMoment) {
  try {
    if (queue) store().write(QUEUE_FILE, JSON.stringify(queue));
    store().write(MOMENT_FILE, JSON.stringify(moment));
  } catch (err) {
    console.warn('Resume: could not save the spot', err);
  }
}

function clearLocal() {
  try {
    store().remove(QUEUE_FILE);
    store().remove(MOMENT_FILE);
  } catch {
    // Nothing saved, or the folder is gone.
  }
}

// ---------- Saving ----------

/** The queue as last saved (or restored), and its moment. */
let saved: { queue: LocalQueue; moment: LocalMoment } | null = null;
let mark: SavedMark | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let pending: 'queue' | 'moment' | null = null;
let sending = false;
let sendAgain = false;

const device = () => ({
  deviceId: useSession.getState().deviceId,
  deviceName: (Device.deviceName ?? Device.modelName ?? (Platform.OS === 'ios' ? 'iPhone' : Platform.OS === 'android' ? 'Android' : 'Browser')).slice(0, 80),
});
const signedInAs = () => useSession.getState().session?.userId;

type Spot = { queue: LocalQueue; moment: LocalMoment };

/** One save to the server: only the moment when it already holds this queue, else the whole spot. */
async function sendOnce(now: Spot): Promise<number> {
  const { queue, moment } = now;
  if (moment.serverSavedAt !== null && !needsWhole) {
    try {
      const r = await twuanflix.saveListeningMoment({ ...device(), queueId: queue.queueId, index: moment.index, position: Math.max(0, Math.round(moment.position * 10) / 10) });
      return r.savedAt;
    } catch (err) {
      // 409: the server's queue is a different one (another device saved since): ours is the newest now.
      if (!(err instanceof TwuanflixError) || err.status !== 409) throw err;
    }
  }
  const r = await twuanflix.saveListening({ ...device(), ...toSaved(queue, moment.index, moment.position) });
  needsWhole = false;
  return r.savedAt;
}

/** Tells the server what this phone has saved. A failure leaves `unsynced` set, and the next save tries again. */
async function send() {
  if (!saved || !twuanflixConfigured() || !useSession.getState().deviceId) return;
  if (sending) return void (sendAgain = true);
  sending = true;
  try {
    do {
      sendAgain = false;
      const now: Spot | null = saved;
      if (!now) break;
      const savedAt = await sendOnce(now);
      const latest: Spot | null = saved;
      // Unless it changed while this was on its way (that change sends again).
      if (latest === now) {
        saved = { queue: now.queue, moment: { ...now.moment, serverSavedAt: savedAt, unsynced: false } };
        writeLocal(null, saved.moment);
      } else if (latest && latest.queue.queueId === now.queue.queueId) latest.moment.serverSavedAt = savedAt;
    } while (sendAgain);
  } catch {
    // Offline, the server is down, or it is older than this feature: this phone's copy still works.
  } finally {
    sending = false;
  }
}
/** The server doesn't have this queue yet (it changed here since the last whole save). */
let needsWhole = false;

function save(kind: 'queue' | 'moment') {
  const userId = signedInAs();
  const s = usePlayer.getState();
  if (!userId || !s.queue[s.index] || player.dormant()) return;
  if (kind === 'queue' || !saved || !mark) {
    const snap = snapshot(s, userId, randomId(), djReason, s.source === DJ_SOURCE ? djAfter() : undefined);
    if (!snap) return;
    saved = { queue: snap.queue, moment: { queueId: snap.queue.queueId, index: snap.index, position: s.position, serverSavedAt: null, unsynced: true } };
    mark = { queue: s.queue, shuffle: s.shuffle, repeat: s.repeat, source: s.source, start: snap.start, count: snap.queue.tracks.length, index: s.index, position: s.position, playing: s.playing };
    needsWhole = true;
    writeLocal(saved.queue, saved.moment);
  } else {
    saved = { queue: saved.queue, moment: { ...saved.moment, index: s.index - mark.start, position: s.position, unsynced: true } };
    mark = { ...mark, index: s.index, position: s.position, playing: s.playing };
    writeLocal(null, saved.moment);
  }
  void send();
}

function flush() {
  if (timer) clearTimeout(timer);
  timer = undefined;
  const kind = pending;
  pending = null;
  if (kind) save(kind);
}

function onPlayerChange() {
  const s = usePlayer.getState();
  if (!s.queue.length) {
    // Stopped (sign-out): this phone forgets; the server's copy stays for the person's other devices.
    if (saved || mark) clearLocal();
    saved = null;
    mark = null;
    pending = null;
    return;
  }
  if (player.dormant()) return;
  // `playing` is remembered as it goes, so a pause is seen as one.
  const need = saveNeeded(mark, s);
  if (mark && !need && mark.playing !== s.playing) mark = { ...mark, playing: s.playing };
  if (!need) return;
  // Queue edits come in bursts (a drag, a shuffle): one save once they settle. A pause saves almost at once.
  // The player reports twice a second, so the wait only starts again for a new queue change.
  const upgrade = need === 'queue' && pending !== 'queue';
  const burst = need === 'queue' && s.queue !== seenQueue;
  seenQueue = s.queue;
  if (pending !== 'queue') pending = need;
  if (timer && !upgrade && !burst) return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(flush, pending === 'queue' ? 1500 : 400);
}
let seenQueue: unknown;

// ---------- Restoring ----------

/** Shows a saved spot in the player, paused. False if the person has started something meanwhile. */
function show(queue: LocalQueue, moment: LocalMoment): boolean {
  const ok = player.restore(queue.tracks, moment.index, moment.position, { source: queue.source, shuffle: queue.shuffle, repeat: queue.repeat, order: queue.order });
  if (!ok) return false;
  if (queue.source === DJ_SOURCE) restoreDj(queue.djAfter, queue.tracks.flatMap((t) => (t.why ? [[t.id, t.why] as const] : [])));
  const s = usePlayer.getState();
  saved = { queue, moment };
  // As if just saved, so showing it saves nothing: only what the person does next is new.
  mark = { queue: s.queue, shuffle: s.shuffle, repeat: s.repeat, source: s.source, start: 0, count: queue.tracks.length, index: s.index, position: s.position, playing: false };
  needsWhole = false;
  return true;
}

const norm = (id: string) => id.replace(/-/g, '').toLowerCase();
async function lookUp(ids: string[]): Promise<Map<string, Track>> {
  const items = await music.songsByIds([...new Set(ids)]);
  return new Map(items.map((i) => [norm(i.Id), toTrack(i)]));
}

/** How many songs from the current one are checked against the library when this phone's own spot is shown. */
const CHECK_AHEAD = 120;

let checkedAt = 0;
let checking = false;

/**
 * Puts the newest spot back: this phone's at once, then the server's if another device carried on since.
 * Runs when the app opens (and when it comes back to the front with nothing touched). Never throws.
 */
async function restore() {
  const userId = signedInAs();
  if (!userId || checking) return;
  checking = true;
  checkedAt = Date.now();
  const generation = player.playGeneration();
  const untouched = () => signedInAs() === userId && generation === player.playGeneration() && (!usePlayer.getState().queue.length || player.dormant());
  try {
    let local = saved && player.dormant() ? saved : null;
    if (!local && !usePlayer.getState().queue.length) {
      local = await readLocal(userId);
      if (local && untouched()) show(local.queue, local.moment);
    }
    if (!untouched()) return;

    let server = null;
    if (twuanflixConfigured()) server = (await twuanflix.listening(true).catch(() => null))?.state ?? null;
    if (!untouched()) return;
    const which = choose(local && { queueId: local.queue.queueId, moment: local.moment }, server);

    if (which === 'server-moment' && local && server && local.queue.tracks[server.index]) {
      // The same queue, further along on another device.
      const moment = { queueId: local.queue.queueId, index: server.index, position: server.position, serverSavedAt: server.savedAt, unsynced: false };
      if (show(local.queue, moment)) writeLocal(null, moment);
      return;
    }
    if (which === 'server' || which === 'server-moment') {
      const full = (await twuanflix.listening()).state;
      if (!full?.queue?.length) return;
      const found = await lookUp(full.queue.map((e) => e.id));
      if (!untouched()) return;
      const built = rebuild({ tracks: full.queue, order: full.order, index: full.index, position: full.position }, found);
      if (!built) return;
      const queue: LocalQueue = { v: 1, userId, queueId: full.queueId, tracks: built.tracks, ...(built.order ? { order: built.order } : {}), source: full.source, shuffle: full.shuffle, repeat: full.repeat, ...(full.djAfter ? { djAfter: full.djAfter } : {}) };
      // Songs dropped out: the places no longer match the server's, so the next save sends the whole queue.
      const moment: LocalMoment = { queueId: queue.queueId, index: built.index, position: built.position, serverSavedAt: built.dropped ? null : full.savedAt, unsynced: false };
      if (show(queue, moment)) {
        needsWhole = built.dropped > 0;
        writeLocal(queue, moment);
      }
      return;
    }
    if (which !== 'local' || !local) return;

    // This phone's own spot. Send what the server never got; then check the songs coming up are still there.
    // (Not over a newer save from another device: that one stays until the person plays here.)
    if (local.moment.unsynced) {
      needsWhole = true;
      if (!server || server.savedAt <= (local.moment.serverSavedAt ?? 0)) void send();
    }
    const { queue, moment } = local;
    const ahead = queue.tracks.slice(moment.index, moment.index + CHECK_AHEAD).map((t) => norm(t.id));
    const found = await lookUp(ahead);
    if (!untouched()) return;
    const built = rebuild({ tracks: queue.tracks, order: queue.order, index: moment.index, position: moment.position }, found, new Set(ahead));
    if (!built) {
      // Everything saved has left the library.
      clearLocal();
      saved = null;
      mark = null;
      player.stop();
      return;
    }
    const fresh: LocalQueue = { ...queue, tracks: built.tracks, order: built.order };
    const at: LocalMoment = { ...moment, index: built.index, position: built.position, ...(built.dropped ? { serverSavedAt: null } : {}) };
    if (show(fresh, at)) {
      needsWhole = built.dropped > 0 || local.moment.unsynced;
      writeLocal(fresh, at);
    }
  } catch {
    // Offline or Jellyfin unreachable: what this phone had saved stays as shown (downloads still play).
  } finally {
    checking = false;
  }
}

let started = false;

/** Called once the person is signed in (app start, or a new sign-in). Safe to call again. */
export function startResume() {
  // Web preview only: the screenshot runs reload the page many times and expect an empty player each time
  // (tools/ui-preview/capture.cjs sets this; capture-resume.cjs doesn't).
  if (Platform.OS === 'web' && globalThis.localStorage?.getItem('twuanflix.previewNoResume') === '1') return;
  if (!started) {
    started = true;
    usePlayer.subscribe(onPlayerChange);
    AppState.addEventListener('change', (state) => {
      // Leaving the app: save now (it may be closed while away).
      if (state !== 'active') return flush();
      // Back in front with nothing touched since it opened: another device may have carried on meanwhile.
      if (Date.now() - checkedAt > 30_000 && (!usePlayer.getState().queue.length || player.dormant())) void restore();
    });
  }
  void restore();
}

export type { LocalTrack };
