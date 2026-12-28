// The video download engine on phones (contract: videoDownloads.ts; DESIGN.md §2 "Video downloads";
// DECISIONS.md 2026-11-29).
//
// - The video file is fetched by @kesha-antonov/react-native-background-downloader (iOS background URLSession,
//   Android its own foreground-service downloader), so it keeps going with the screen locked or the app closed.
//   Every download is started at once as its own native task (Android can't start one from the background).
//   Android's downloader runs up to 4 at a time and holds the rest; iOS hands them all to the system, which
//   schedules them itself (several over one HTTP/2 connection when the server speaks it).
// - Subtitles (.vtt) and artwork are small and fetched with expo-file-system after the video has started.
// - Downloads belong to the Jellyfin user who made them. Files: <documents>/downloads/video/<userId>/<itemId>/
//   video.<container>, subs/<index>.vtt, poster|still|backdrop.jpg. The list is
//   <documents>/downloads/video/index.json: per user their records, the native task behind each and offline plays
//   not yet sent, plus the phone-wide "mobile data" setting. The store shows only the signed-in user's downloads;
//   other people's stay on disk (and keep downloading) and show again when they sign back in. Everything is kept
//   out of iCloud backup.
// - File URIs are rebuilt from the folder layout at every start: iOS moves the app's container when the app is
//   updated, so a saved absolute path would go stale.
// - Mobile data: each native task keeps the rule it was created with (the library's isAllowedOverMetered), so a
//   change of the setting restarts the downloads that are still running with the old rule.
// - Wi-Fi or not comes from expo-network (on Android: whether the network is metered, from the files module): a
//   Wi-Fi-only download while the phone is on mobile data (or has no connection) shows 'waiting-wifi'; the
//   library holds it and carries on by itself when Wi-Fi is back.
// - No token on disk: download addresses are saved without their query; the signed-in user's token is added
//   when a task is created.
// - The native task is released (completeHandler) once its outcome is saved, and on every path that drops it.
// - Remux (DESIGN.md "Preparing"): when this phone can't play the original as it is (MKV on iPhone), the
//   Twuanflix server repackages it into an MP4 first. The record waits in 'preparing' while the engine asks the
//   server every 5 s (only while the app is in front; again at start-up and on coming back), then downloads the
//   prepared file like an original. The server's job is released once the file is on the phone, or on cancel.
import { AppState, PermissionsAndroid, Platform } from 'react-native';
import * as Downloader from '@kesha-antonov/react-native-background-downloader';
import * as Network from 'expo-network';
import { video, type DownloadSubtitle, type OfflinePlay, type VideoDownloadPlan } from './jellyfin';
import { excludeFromBackup, freeSpace, isNetworkMetered } from './files';
import { queryClient } from './queryClient';
import { remuxFileUrl, twuanflix, twuanflixConfigured, TwuanflixError, type RemuxJob } from './twuanflix';
import { currentSession, useSession } from './session';
import {
  registerVideoDownloadEngine,
  useVideoDownloads,
  type SavedSubtitle,
  type StartResult,
  type VideoDownload,
  type VideoDownloadEngine,
} from './videoDownloads';

type FS = typeof import('expo-file-system');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require('expo-file-system') as FS;

/** Space kept free on top of the file (DESIGN.md: "file size plus 1 GB"). */
const SPACE_MARGIN = 1024 ** 3;
const PROGRESS_MS = 500;
const PERSIST_MS = 15_000;
const TASK_PREFIX = 'video-';
type ImageKind = 'poster' | 'still' | 'backdrop';
const IMAGE_KINDS: ImageKind[] = ['poster', 'still', 'backdrop'];

/** What the engine keeps per download besides the contract record. */
interface Meta {
  /** The native task's id (TASK_PREFIX + userId + '-' + itemId + '-' + attempt). */
  taskId?: string;
  attempt: number;
  /** The task's mobile data rule (fixed when the task is created). */
  metered: boolean;
  /** The file's address without its query (no token on disk); launch() adds the signed-in user's token. */
  url: string;
  /** What still has to be fetched besides the video (retried at start-up). */
  subtitles: DownloadSubtitle[];
  images: VideoDownloadPlan['images'];
  /** A server remux: the version it repackages and the server's job (none yet, or dropped after 'busy'). */
  remux?: { mediaSourceId: string; jobId?: string };
}

/** One Jellyfin user's downloads. */
interface Bucket {
  /** The Jellyfin address they signed in with (for information; downloads are keyed by user id). */
  serverUrl: string;
  downloads: Record<string, VideoDownload>;
  meta: Record<string, Meta>;
  pending: OfflinePlay[];
  /** Remux jobs to release on the server (a release that failed is tried again later). */
  releases?: string[];
}

interface Index {
  v: 2;
  allowMobileData: boolean;
  askedNotifications?: boolean;
  users: Record<string, Bucket>;
}

let buckets: Record<string, Bucket> = {};
/** The signed-in user's id (whose downloads the store shows). */
let current: string | undefined;
let askedNotifications = false;
/** Native tasks by `${userId}/${itemId}`. */
const tasks = new Map<string, Downloader.DownloadTask>();
const key = (user: string, id: string) => `${user}/${id}`;

// ---- Files ----

const root = () => {
  const d = new fs.Directory(fs.Paths.document, 'downloads', 'video');
  if (!d.exists) d.create({ intermediates: true, idempotent: true });
  return d;
};
const userDir = (user: string) => new fs.Directory(root(), user);
const itemDir = (user: string, id: string) => new fs.Directory(root(), user, id);
const ensureDir = (d: InstanceType<FS['Directory']>) => {
  if (!d.exists) d.create({ intermediates: true, idempotent: true });
  return d;
};
const videoFile = (user: string, id: string, container: string) => new fs.File(itemDir(user, id), `video.${container || 'mp4'}`);
const subFile = (user: string, id: string, index: number) => new fs.File(itemDir(user, id), 'subs', `${index}.vtt`);
const imageFile = (user: string, id: string, kind: ImageKind) => new fs.File(itemDir(user, id), `${kind}.jpg`);
const stripQuery = (url: string) => url.split('?')[0];
/** The background downloader wants a plain path. */
const plainPath = (uri: string) => decodeURIComponent(uri.replace(/^file:\/\//, ''));

function deleteItemFiles(user: string, id: string) {
  try {
    const d = itemDir(user, id);
    if (d.exists) d.delete();
  } catch (err) {
    console.warn('Video downloads: could not delete', id, err);
  }
}

function fileSize(f: InstanceType<FS['File']>): number {
  try {
    return f.exists ? f.size ?? 0 : 0;
  } catch {
    return 0;
  }
}

// ---- Index and store ----

const indexFile = () => new fs.File(root(), 'index.json');
let persistTimer: ReturnType<typeof setTimeout> | undefined;

function persist() {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = undefined;
  try {
    const data: Index = { v: 2, allowMobileData: useVideoDownloads.getState().allowMobileData, askedNotifications, users: buckets };
    const f = indexFile();
    if (!f.exists) f.create({ intermediates: true });
    f.writeSync(JSON.stringify(data));
  } catch (err) {
    console.warn('Video downloads: could not save the list', err);
  }
}
const persistSoon = () => {
  if (!persistTimer) persistTimer = setTimeout(persist, PERSIST_MS);
};

const bucket = (user: string): Bucket => (buckets[user] ??= { serverUrl: '', downloads: {}, meta: {}, pending: [] });
/** Shows the signed-in user's downloads in the store. */
function publish() {
  useVideoDownloads.setState({ downloads: current && buckets[current] ? buckets[current].downloads : {} });
}
const get = (user: string, id: string): VideoDownload | undefined => buckets[user]?.downloads[id];
function patch(user: string, id: string, p: Partial<VideoDownload>) {
  const b = buckets[user];
  const cur = b?.downloads[id];
  if (!b || !cur) return;
  b.downloads = { ...b.downloads, [id]: { ...cur, ...p } };
  if (user === current) publish();
}
function put(user: string, d: VideoDownload) {
  const b = bucket(user);
  b.downloads = { ...b.downloads, [d.itemId]: d };
  if (user === current) publish();
}
function drop(user: string, id: string) {
  const b = buckets[user];
  if (!b) return;
  const downloads = { ...b.downloads };
  delete downloads[id];
  b.downloads = downloads;
  delete b.meta[id];
  if (user === current) publish();
}

/** Rebuilds file URIs from the folder layout (the app's container path can change between app versions). */
function rebase(user: string, d: VideoDownload): VideoDownload {
  const images: VideoDownload['images'] = {};
  for (const k of IMAGE_KINDS) {
    const f = imageFile(user, d.itemId, k);
    if (f.exists) images[k] = f.uri;
  }
  const subtitles = d.subtitles.map((s) => ({ ...s, localUri: subFile(user, d.itemId, s.index).uri })).filter((s) => new fs.File(s.localUri).exists);
  const v = videoFile(user, d.itemId, d.container);
  return { ...d, images, subtitles, localUri: d.state === 'done' ? v.uri : undefined };
}

let loading: Promise<void> | undefined;
/** Reads the list once (every contract function waits for it). */
function load(): Promise<void> {
  return (loading ??= (async () => {
    watchNetwork();
    try {
      const f = indexFile();
      if (f.exists) {
        const saved = JSON.parse(await f.text()) as Partial<Index>;
        if (saved.v === 2) {
          askedNotifications = !!saved.askedNotifications;
          buckets = {};
          for (const [user, b] of Object.entries(saved.users ?? {})) {
            const downloads: Record<string, VideoDownload> = {};
            for (const [id, d] of Object.entries(b.downloads ?? {})) downloads[id] = rebase(user, d);
            const meta: Record<string, Meta> = {};
            for (const [id, m] of Object.entries(b.meta ?? {})) meta[id] = { ...m, url: m.remux ? m.url : stripQuery(m.url) };
            buckets[user] = { serverUrl: b.serverUrl ?? '', downloads, meta, pending: b.pending ?? [], releases: b.releases ?? [] };
          }
          useVideoDownloads.setState({ allowMobileData: !!saved.allowMobileData });
        }
      }
    } catch (err) {
      console.warn('Video downloads: could not read the list', err);
    }
    current = useSession.getState().session?.userId;
    publish();
  })());
}

// ---- Who is signed in ----

/** Follows the signed-in user: the store shows their downloads; a new user gets their server checked and plays sent. */
function followUser() {
  const s = useSession.getState().session;
  const user = s?.userId;
  if (user === current) return false;
  current = user;
  if (user && s) bucket(user).serverUrl = s.jellyfinUrl;
  videoUrlCache = undefined;
  publish();
  return !!user;
}

/** The signed-in user (after loading the list), or undefined when signed out. */
async function me(): Promise<string | undefined> {
  await load();
  followUser();
  return current;
}

// ---- Network (expo-network) ----

let net: { type?: Network.NetworkStateType; connected: boolean; metered?: boolean } = { connected: true };
let watching = false;
/**
 * A Wi-Fi-only task is held by the system. iOS: not on Wi-Fi or Ethernet (UNKNOWN counts as fine). Android:
 * no connection or a metered one (its downloader follows "metered", so a metered hotspot holds it too).
 */
const offWifi = () =>
  !net.connected ||
  (Platform.OS === 'android' && net.metered !== undefined
    ? net.metered
    : net.type === Network.NetworkStateType.CELLULAR || net.type === Network.NetworkStateType.NONE);

function setNet(s: Network.NetworkState) {
  const was = net.connected;
  net = { type: s.type, connected: s.isConnected !== false, metered: net.metered };
  applyNetwork();
  if (!was && net.connected) void engine.syncPending(); // the connection is back
  if (Platform.OS === 'android')
    void isNetworkMetered().then((metered) => {
      net = { ...net, metered };
      applyNetwork();
    });
}

function watchNetwork() {
  if (watching) return;
  watching = true;
  try {
    Network.getNetworkStateAsync().then(setNet, () => undefined);
    Network.addNetworkStateListener(setNet);
  } catch (err) {
    console.warn('Video downloads: no network state in this build', err);
  }
}

/** 'waiting-wifi' while a Wi-Fi-only task can't run; back to 'downloading' / 'queued' when it can. */
function applyNetwork() {
  for (const [user, b] of Object.entries(buckets))
    for (const d of Object.values(b.downloads)) applyNetworkTo(user, d.itemId);
}
function applyNetworkTo(user: string, id: string) {
  const d = get(user, id);
  const m = buckets[user]?.meta[id];
  if (!d || !m?.taskId) return;
  const held = !m.metered && offWifi();
  if (held && (d.state === 'queued' || d.state === 'downloading')) patch(user, id, { state: 'waiting-wifi' });
  else if (!held && d.state === 'waiting-wifi') patch(user, id, { state: d.bytesDownloaded > 0 ? 'downloading' : 'queued' });
}

// ---- Native tasks ----

let configured = false;
function configure() {
  try {
    Downloader.setConfig({
      allowsCellularAccess: useVideoDownloads.getState().allowMobileData,
      progressInterval: 1000,
      showNotificationsEnabled: true,
      // Not grouped: 'summaryOnly' would hide each download's Cancel button.
      notificationsGrouping: { enabled: false },
      // Cancel on the Android notification fires the error handler with errorCode -1 (handled below).
      showCancelAction: true,
    });
    configured = true;
  } catch (err) {
    console.warn('Video downloads: downloader not available', err);
  }
}

const taskTitle = (d: VideoDownload) => {
  const it = d.item;
  if (it.Type === 'Episode' && it.SeriesName) return `${it.SeriesName} · S${it.ParentIndexNumber ?? '?'} · E${it.IndexNumber ?? '?'}`;
  return it.Name;
};

const lastProgress = new Map<string, number>();

/** Lets the native side drop a finished or failed task (after its outcome is saved). */
function release(taskId: string) {
  try {
    Downloader.completeHandler(taskId)?.catch(() => undefined);
  } catch {
    // not linked
  }
}

/** Attaches the handlers for one item's task; stale tasks (an older attempt) are ignored. */
function bind(user: string, id: string, task: Downloader.DownloadTask) {
  const k = key(user, id);
  tasks.set(k, task);
  const isCurrent = () => buckets[user]?.meta[id]?.taskId === task.id;
  task
    .begin(({ expectedBytes }) => {
      if (!isCurrent()) return;
      const d = get(user, id);
      if (!d) return;
      patch(user, id, { state: d.state === 'paused' ? 'paused' : 'downloading', bytesTotal: expectedBytes > 0 ? expectedBytes : d.bytesTotal });
    })
    .progress(({ bytesDownloaded, bytesTotal }) => {
      if (!isCurrent()) return;
      const d = get(user, id);
      if (!d || d.state === 'paused' || d.state === 'done') return;
      const now = Date.now();
      if (d.state === 'downloading' && now - (lastProgress.get(k) ?? 0) < PROGRESS_MS) return;
      lastProgress.set(k, now);
      // Bytes arriving means it runs, whatever the last network report said.
      patch(user, id, { state: 'downloading', bytesDownloaded, bytesTotal: bytesTotal > 0 ? bytesTotal : d.bytesTotal });
      persistSoon();
    })
    .done(({ location, bytesTotal }) => {
      if (!isCurrent()) return release(task.id);
      void finish(user, id, task.id, location, bytesTotal);
    })
    .error(({ error, errorCode }) => {
      if (!isCurrent()) return release(task.id);
      tasks.delete(k);
      const d = get(user, id);
      const m = buckets[user]?.meta[id];
      if (!d || !m) return release(task.id);
      if (errorCode === -1 && Platform.OS === 'android') {
        // Cancel tapped on the notification (Android). On iOS -1 is a task that couldn't start: failed below.
        deleteItemFiles(user, id);
        drop(user, id);
        persist();
        return release(task.id);
      }
      m.taskId = undefined;
      // iOS: a task that timed out before any byte arrived (-1001, e.g. held for Wi-Fi too long) starts again.
      if (Platform.OS === 'ios' && errorCode === -1001 && d.bytesDownloaded === 0 && m.attempt < 20 && user === current) {
        persist();
        release(task.id);
        void launch(user, id);
        return;
      }
      console.warn('Video downloads: failed', id, errorCode, error);
      patch(user, id, { state: 'failed' });
      persist();
      release(task.id);
    });
}

async function finish(user: string, id: string, taskId: string, location: string | undefined, bytesTotal: number) {
  const k = key(user, id);
  tasks.delete(k);
  lastProgress.delete(k);
  const d = get(user, id);
  if (!d) return release(taskId);
  const target = videoFile(user, id, d.container);
  try {
    if (!target.exists && location) {
      const src = new fs.File(location.startsWith('file://') ? location : `file://${location}`);
      if (src.exists) src.moveSync(target);
    }
  } catch (err) {
    console.warn('Video downloads: could not move the file', id, err);
  }
  const m = buckets[user]?.meta[id];
  if (m) m.taskId = undefined;
  const size = fileSize(target);
  if (!size) {
    patch(user, id, { state: 'failed' });
    persist();
    return release(taskId);
  }
  await excludeFromBackup(target.uri);
  patch(user, id, { state: 'done', localUri: target.uri, bytesDownloaded: size, bytesTotal: size || bytesTotal });
  const job = m?.remux?.jobId;
  if (m?.remux) {
    m.remux.jobId = undefined;
    m.url = '';
  }
  persist();
  release(taskId);
  // The server's prepared copy isn't needed any more.
  if (job) void releaseJob(user, job);
  // A finished download means the server answered: a good moment for what's left.
  if (user === current) {
    void fetchExtras(user, id);
    void engine.syncPending();
  }
}

/** Creates and starts a fresh native task for the item (a new attempt: the old one is stopped first). */
async function launch(user: string, id: string): Promise<boolean> {
  const d = get(user, id);
  const m = buckets[user]?.meta[id];
  if (!d || !m || !m.url) return false;
  if (!configured) configure();
  const k = key(user, id);
  const old = tasks.get(k);
  if (old) {
    tasks.delete(k);
    await old.stop().catch(() => undefined);
  }
  const target = videoFile(user, id, d.container);
  try {
    ensureDir(itemDir(user, id));
    if (target.exists) target.delete();
  } catch {
    // The downloader overwrites it anyway.
  }
  // The token is the signed-in user's: someone else's download can't be (re)started now.
  let token: string;
  try {
    const s = currentSession();
    if (s.userId !== user) throw new Error('not signed in as this user');
    token = s.token;
  } catch {
    m.taskId = undefined;
    patch(user, id, { state: 'failed' });
    persist();
    return false;
  }
  const allow = useVideoDownloads.getState().allowMobileData;
  m.attempt += 1;
  m.taskId = `${TASK_PREFIX}${user}-${id}-${m.attempt}`;
  m.metered = allow;
  patch(user, id, { state: 'queued', bytesDownloaded: 0, localUri: undefined });
  try {
    const task = Downloader.createDownloadTask({
      id: m.taskId,
      url: m.remux ? remuxFileUrl(m.url) : `${stripQuery(m.url)}?${new URLSearchParams({ ApiKey: token })}`,
      destination: plainPath(target.uri),
      metadata: { itemId: id, userId: user },
      isAllowedOverMetered: allow,
      notificationTitle: taskTitle(d),
    });
    bind(user, id, task);
    task.start();
    applyNetworkTo(user, id);
    persist();
    return true;
  } catch (err) {
    console.warn('Video downloads: could not start', id, err);
    m.taskId = undefined;
    patch(user, id, { state: 'failed' });
    persist();
    return false;
  }
}

/** Subtitles and artwork still missing for an item (small files, plain GETs). */
async function fetchExtras(user: string, id: string) {
  const m = buckets[user]?.meta[id];
  if (!m || !get(user, id)) return;
  const save = async (url: string, f: InstanceType<FS['File']>) => {
    if (f.exists && fileSize(f) > 0) return true;
    try {
      ensureDir(f.parentDirectory);
      const done = await fs.File.downloadFileAsync(url, f, { idempotent: true });
      if (!fileSize(done)) {
        done.delete();
        return false;
      }
      await excludeFromBackup(done.uri);
      return true;
    } catch {
      try {
        if (f.exists) f.delete(); // Android can leave a partial file
      } catch {
        // ignore
      }
      return false;
    }
  };
  const subsLeft: DownloadSubtitle[] = [];
  const saved: SavedSubtitle[] = [];
  await Promise.all(
    m.subtitles.map(async (s) => {
      const f = subFile(user, id, s.index);
      if (await save(s.url, f)) {
        const { url: _url, ...rest } = s;
        saved.push({ ...rest, localUri: f.uri });
      } else subsLeft.push(s);
    }),
  );
  const images: VideoDownload['images'] = {};
  const imagesLeft: VideoDownloadPlan['images'] = {};
  await Promise.all(
    IMAGE_KINDS.map(async (k) => {
      const url = m.images[k];
      const f = imageFile(user, id, k);
      if (f.exists) images[k] = f.uri;
      else if (url && (await save(url, f))) images[k] = f.uri;
      else if (url) imagesLeft[k] = url;
    }),
  );
  const d = get(user, id);
  const b = buckets[user];
  if (!d || !b?.meta[id]) {
    // Removed while fetching.
    if (!d) deleteItemFiles(user, id);
    return;
  }
  const order = new Map(m.subtitles.map((s, i) => [s.index, i]));
  const merged = [...d.subtitles.filter((s) => !saved.some((x) => x.index === s.index)), ...saved].sort(
    (a, z) => (order.get(a.index) ?? 99) - (order.get(z.index) ?? 99),
  );
  patch(user, id, { subtitles: merged, images: { ...d.images, ...images } });
  b.meta[id] = { ...b.meta[id], subtitles: subsLeft, images: imagesLeft };
  persist();
}

// ---- Starting ----

let videoUrlCache: { url: string | undefined; at: number } | undefined;
/** The direct video address from /api/me (cached 10 minutes), else Jellyfin's own address. */
async function streamBaseUrl(): Promise<string | undefined> {
  if (videoUrlCache && Date.now() - videoUrlCache.at < 10 * 60_000) return videoUrlCache.url;
  if (!twuanflixConfigured()) return undefined;
  try {
    const info = await twuanflix.me();
    videoUrlCache = { url: info.videoUrl || undefined, at: Date.now() };
    return videoUrlCache.url;
  } catch {
    return videoUrlCache?.url;
  }
}

// ---- Remux (server-side repackaging) ----
type Plan = VideoDownloadPlan;
/** Errors from the Twuanflix server that won't get better by asking again: 403 no download rights, 503 remux off. */
const remuxRefusal = (err: unknown): 'not-allowed' | 'cant-save' | undefined =>
  err instanceof TwuanflixError ? (err.status === 403 ? 'not-allowed' : err.status === 503 ? 'cant-save' : undefined) : undefined;
const isRemux = (plan: Plan) => plan.kind === 'remux' && !!plan.remux;
/** Bytes the download will take on the phone. */
const planBytes = (plan: Plan) => (isRemux(plan) ? plan.remux!.expectedBytes : plan.sizeBytes);

/** Releases a server job (best effort; kept for a later try when it fails). */
async function releaseJob(user: string, jobId: string) {
  try {
    if (useSession.getState().session?.userId !== user) throw new Error('not signed in');
    try {
      await twuanflix.remuxRelease(jobId);
    } catch (err) {
      if (!(err instanceof TwuanflixError && err.status === 404)) throw err; // 404: already gone
    }
    const b = buckets[user];
    if (b?.releases?.includes(jobId)) {
      b.releases = b.releases.filter((j) => j !== jobId);
      persist();
    }
  } catch {
    const b = bucket(user);
    if (!b.releases?.includes(jobId)) {
      b.releases = [...(b.releases ?? []), jobId];
      persist();
    }
  }
}
async function retryReleases(user: string) {
  for (const j of [...(buckets[user]?.releases ?? [])]) await releaseJob(user, j);
}

/** Acts on the server's answer for one preparing download. */
async function onJob(user: string, id: string, job: RemuxJob) {
  const d = get(user, id);
  const m = buckets[user]?.meta[id];
  if (!d || !m?.remux || d.state !== 'preparing') {
    // Cancelled or paused meanwhile: a cancelled one's job goes; a paused one keeps it.
    if (!d) void releaseJob(user, job.jobId);
    return;
  }
  m.remux.jobId = job.jobId;
  if (job.state === 'ready' && job.url) {
    m.url = job.url; // no sign-in in it; launch() adds it (remuxFileUrl)
    patch(user, id, { bytesTotal: job.sizeBytes || d.bytesTotal });
    persist();
    // Android only starts downloads while the app is in front: otherwise it stays 'preparing' until then.
    if (Platform.OS === 'android' && AppState.currentState !== 'active') return;
    await launch(user, id);
    return;
  }
  if (job.state === 'failed') {
    if (job.error === 'busy') {
      m.remux.jobId = undefined; // the server is full: ask again on a later round
      persist();
      return;
    }
    console.warn('Video downloads: the server could not prepare', id, job.error);
    m.remux.jobId = undefined;
    patch(user, id, { state: 'failed' });
    persist();
    void releaseJob(user, job.jobId);
    return;
  }
  persist(); // still preparing
}

/** One round for the signed-in user's preparing downloads: start a job, ask how it's going, or launch a ready one. */
let polling = false;
async function pollRemux() {
  const user = current;
  const b = user ? buckets[user] : undefined;
  if (!user || !b || polling || useSession.getState().session?.userId !== user) return;
  polling = true;
  try {
    for (const d of Object.values(b.downloads)) {
      if (d.state !== 'preparing') continue;
      const m = b.meta[d.itemId];
      if (!m?.remux) continue;
      try {
        if (m.url) {
          // Ready earlier (while Android had the app in the background).
          if (Platform.OS === 'android' && AppState.currentState !== 'active') continue;
          await launch(user, d.itemId);
        } else if (m.remux.jobId) {
          await onJob(user, d.itemId, await twuanflix.remuxStatus(m.remux.jobId));
        } else {
          await onJob(user, d.itemId, await twuanflix.remuxPrepare(d.itemId, m.remux.mediaSourceId));
        }
      } catch (err) {
        if (!m.remux) continue;
        if (remuxRefusal(err)) {
          // No download rights, or the server's remux was switched off: this one can't be prepared.
          m.remux.jobId = undefined;
          patch(user, d.itemId, { state: 'failed' });
          persist();
        } else if (err instanceof TwuanflixError && err.status === 404) {
          // A job the server forgot (it restarted): prepare again next round. A prepare that 404s (item gone) fails.
          if (m.remux.jobId) m.remux.jobId = undefined;
          else patch(user, d.itemId, { state: 'failed' });
          persist();
        }
        // Anything else (unreachable, timeouts): try again next round.
      }
    }
  } finally {
    polling = false;
  }
}

let pollTimer: ReturnType<typeof setInterval> | undefined;
/** Asks every 5 s while the app is in front (nothing is sent when nothing is preparing). */
function setPolling(on: boolean) {
  if (on && !pollTimer) {
    pollTimer = setInterval(() => void pollRemux(), 5000);
    void pollRemux();
  } else if (!on && pollTimer) {
    clearInterval(pollTimer);
    pollTimer = undefined;
  }
}

type Planned = { ok: true; plan: Plan } | { ok: false; result: StartResult };

async function planFor(itemId: string): Promise<Planned> {
  let plan: Plan;
  try {
    plan = await video.downloadPlan(itemId, { streamBaseUrl: await streamBaseUrl() });
  } catch {
    return { ok: false, result: { ok: false, reason: 'offline' } };
  }
  if (!plan.url && !isRemux(plan)) return { ok: false, result: { ok: false, reason: plan.reason === 'policy' ? 'not-allowed' : 'cant-save' } };
  return { ok: true, plan };
}

async function askNotificationsOnce() {
  if (Platform.OS !== 'android' || askedNotifications) return;
  askedNotifications = true;
  try {
    if (Number(Platform.Version) >= 33 && PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS) {
      await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
    }
  } catch {
    // The download runs either way; only its notification is hidden.
  }
}

/** Creates the record and starts the file; with `hold`, leaves it 'paused' without a task (Resume starts it). */
async function begin(user: string, itemId: string, plan: Plan, hold = false): Promise<StartResult> {
  const old = get(user, itemId);
  const remux = isRemux(plan);
  // An earlier remux job for this item (a retry) goes.
  const oldJob = bucket(user).meta[itemId]?.remux?.jobId;
  if (oldJob) void releaseJob(user, oldJob);
  const record: VideoDownload = {
    itemId,
    mediaSourceId: plan.mediaSourceId,
    state: 'queued',
    bytesDownloaded: 0,
    bytesTotal: planBytes(plan),
    // Jellyfin's size for the original (checkDownloads compares it); unknown (0) for a remux, whose file differs.
    sizeBytes: remux ? 0 : plan.sizeBytes,
    container: plan.container || 'mp4',
    durationSeconds: plan.durationSeconds,
    subtitles: [],
    audioTracks: plan.audioTracks,
    embeddedSubtitles: plan.embeddedSubtitles,
    segments: plan.segments,
    images: {},
    item: plan.item,
    addedAt: old?.addedAt ?? Date.now(),
  };
  if (remux) record.state = 'preparing';
  if (hold) record.state = 'paused';
  if (old && old.container !== record.container) deleteItemFiles(user, itemId);
  const b = bucket(user);
  b.meta[itemId] = {
    attempt: b.meta[itemId]?.attempt ?? 0,
    metered: false,
    url: plan.url ? stripQuery(plan.url) : '',
    subtitles: plan.subtitles,
    images: plan.images,
    ...(remux ? { remux: { mediaSourceId: plan.remux!.mediaSourceId } } : {}),
  };
  try {
    ensureDir(itemDir(user, itemId));
    await excludeFromBackup(root().uri);
  } catch {
    // launch() reports it
  }
  put(user, record);
  if (hold) {
    persist();
    void fetchExtras(user, itemId);
    return { ok: false, reason: 'failed' }; // not started (held); the caller counts it
  }
  if (remux) {
    // The server prepares the file first; the poll starts the download when it's ready.
    persist();
    void fetchExtras(user, itemId);
    try {
      await onJob(user, itemId, await twuanflix.remuxPrepare(itemId, plan.remux!.mediaSourceId));
    } catch (err) {
      const refused = remuxRefusal(err) ?? (err instanceof TwuanflixError && err.status === 404 ? 'cant-save' : undefined);
      if (refused) {
        // Refused outright: nothing is kept, the screen says why.
        deleteItemFiles(user, itemId);
        drop(user, itemId);
        persist();
        return { ok: false, reason: refused };
      }
      // Unreachable for now: the next poll round asks again.
    }
    if (AppState.currentState === 'active') setPolling(true);
    return get(user, itemId)?.state === 'failed' ? { ok: false, reason: 'failed' } : { ok: true };
  }
  const ok = await launch(user, itemId);
  if (ok) void fetchExtras(user, itemId);
  return ok ? { ok: true } : { ok: false, reason: 'failed' };
}

const busy = (d: VideoDownload | undefined) => !!d && d.state !== 'failed';

async function startOne(itemId: string): Promise<StartResult> {
  const user = await me();
  if (!user) return { ok: false, reason: 'failed' };
  if (busy(get(user, itemId))) return { ok: true };
  const p = await planFor(itemId);
  if (!p.ok) return p.result;
  const free = await freeSpace();
  const need = planBytes(p.plan) + SPACE_MARGIN;
  if (free < need) return { ok: false, reason: 'no-space', neededBytes: need, freeBytes: free };
  await askNotificationsOnce();
  return begin(user, itemId, p.plan);
}

async function startMany(itemIds: string[]): Promise<StartResult> {
  const user = await me();
  if (!user) return { ok: false, reason: 'failed' };
  const ids = [...new Set(itemIds)].filter((id) => !busy(get(user, id)));
  if (!ids.length) return { ok: true };
  // Each episode starts as soon as its own plan is in (three plans at a time), while the running total fits:
  // Android only lets the app start downloads while it's in front, so nothing waits for the whole season.
  const free = await freeSpace();
  let total = SPACE_MARGIN;
  let wanted = SPACE_MARGIN;
  let started = 0;
  let held = 0;
  let skippedForSpace = false;
  let firstFail: StartResult | undefined;
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(3, ids.length) }, async () => {
      while (next < ids.length) {
        const id = ids[next++];
        const p = await planFor(id);
        if (!p.ok) {
          firstFail ??= p.result;
          continue;
        }
        wanted += planBytes(p.plan);
        if (total + planBytes(p.plan) > free) {
          skippedForSpace = true;
          continue;
        }
        total += planBytes(p.plan);
        if (Platform.OS === 'android' && AppState.currentState !== 'active') {
          // Too late to start it from here: saved as 'paused', Resume starts it.
          await begin(user, id, p.plan, true);
          held++;
          continue;
        }
        await askNotificationsOnce();
        const r = await begin(user, id, p.plan);
        if (r.ok) started++;
        else firstFail ??= r;
      }
    }),
  );
  // Some (or all) didn't fit: say so with the whole season's size, even if others started.
  if (skippedForSpace) return { ok: false, reason: 'no-space', neededBytes: wanted, freeBytes: free };
  if (started || held) return { ok: true };
  return firstFail ?? { ok: false, reason: 'failed' };
}

// ---- Offline plays (only the signed-in user's are sent: they go with that user's session) ----

let syncing: Promise<void> | undefined;
/** The item open in the player: its pending play is left alone until it closes. */
let playing: string | null = null;
async function syncPendingNow() {
  const user = current;
  const b = user ? buckets[user] : undefined;
  if (!user || !b?.pending.length || useSession.getState().session?.userId !== user) return;
  let synced = false;
  for (const p of [...b.pending]) {
    if (current !== user) break; // signed out or switched meanwhile
    if (p.itemId === playing) continue;
    let res: 'synced' | 'server-newer' | 'failed';
    try {
      res = await video.syncOfflinePlay(p); // may set p.heardAt (the start went out): saved below
    } catch {
      res = 'failed';
    }
    if (res === 'failed') {
      persist();
      continue;
    }
    if (res === 'synced') synced = true;
    // Drop this record (a newer viewing recorded meanwhile is a different object and stays).
    b.pending = b.pending.filter((x) => x !== p);
    persist();
  }
  // Continue watching, Next up and watched marks now include it.
  if (synced) void queryClient.invalidateQueries({ queryKey: ['video'] });
}

let syncSoonTimer: ReturnType<typeof setTimeout> | undefined;

// ---- Start-up ----

async function reattach() {
  if (!configured) configure();
  let existing: Downloader.DownloadTask[] = [];
  try {
    existing = await Downloader.getExistingDownloadTasks();
  } catch (err) {
    console.warn('Video downloads: could not list running downloads', err);
    return;
  }
  const seen = new Set<string>();
  for (const task of existing) {
    if (!task.id.startsWith(TASK_PREFIX)) continue;
    const id = typeof task.metadata?.itemId === 'string' ? (task.metadata.itemId as string) : '';
    const user = typeof task.metadata?.userId === 'string' ? (task.metadata.userId as string) : '';
    const d = id && user ? get(user, id) : undefined;
    if (!d || buckets[user]?.meta[id]?.taskId !== task.id || d.state === 'done') {
      // Left over (removed, or an older attempt): stop and release it.
      task.stop().catch(() => undefined).finally(() => release(task.id));
      continue;
    }
    seen.add(key(user, id));
    bind(user, id, task);
    if (task.state === 'DONE') {
      // Finished while the app was closed. When the file isn't in place yet, the done event still comes (the
      // handlers are bound), and healFinished catches it otherwise.
      if (fileSize(videoFile(user, id, d.container)) > 0) void finish(user, id, task.id, undefined, task.bytesTotal);
    }
    else if (task.state === 'PAUSED') patch(user, id, { state: 'paused', bytesDownloaded: task.bytesDownloaded, bytesTotal: task.bytesTotal || d.bytesTotal });
    else if (task.state === 'FAILED') patch(user, id, { state: 'failed' });
    else {
      patch(user, id, { state: task.bytesDownloaded > 0 ? 'downloading' : 'queued', bytesDownloaded: task.bytesDownloaded, bytesTotal: task.bytesTotal || d.bytesTotal });
      applyNetworkTo(user, id);
    }
  }
  // Downloads whose native task is gone: done if the whole file is there, else failed (Download again restarts).
  for (const [user, b] of Object.entries(buckets)) {
    for (const d of Object.values(b.downloads)) {
      if (d.state === 'done' || d.state === 'failed' || seen.has(key(user, d.itemId))) continue;
      // Never had a task: waiting for the server (remux), or held 'paused' until Resume.
      if (!b.meta[d.itemId]?.taskId && (d.state === 'preparing' || d.state === 'paused')) continue;
      const f = videoFile(user, d.itemId, d.container);
      const size = fileSize(f);
      if (b.meta[d.itemId]) b.meta[d.itemId].taskId = undefined;
      if (size > 0 && d.bytesTotal > 0 && size >= d.bytesTotal) {
        await excludeFromBackup(f.uri);
        patch(user, d.itemId, { state: 'done', localUri: f.uri, bytesDownloaded: size, bytesTotal: size });
      } else patch(user, d.itemId, { state: 'failed' });
    }
  }
  persist();
  await healFinished();
}

/** A 'failed' download with no task whose whole file is there is really done (finished while the app was closed). */
async function healFinished() {
  let changed = false;
  for (const [user, b] of Object.entries(buckets)) {
    for (const d of Object.values(b.downloads)) {
      if (d.state !== 'failed' || b.meta[d.itemId]?.taskId || d.bytesTotal <= 0) continue;
      const f = videoFile(user, d.itemId, d.container);
      const size = fileSize(f);
      if (size < d.bytesTotal) continue;
      await excludeFromBackup(f.uri);
      patch(user, d.itemId, { state: 'done', localUri: f.uri, bytesDownloaded: size, bytesTotal: size });
      changed = true;
    }
  }
  if (changed) persist();
}

/** For the signed-in user: which finished downloads the server removed or replaced (never deletes anything). */
async function checkServer(user: string) {
  const b = buckets[user];
  const done = Object.values(b?.downloads ?? {}).filter((d) => d.state === 'done');
  if (!b || !done.length || useSession.getState().session?.userId !== user) return;
  let res: { itemId: string; state: 'ok' | 'removed' | 'changed' }[];
  try {
    res = await video.checkDownloads(done.map((d) => ({ itemId: d.itemId, mediaSourceId: d.mediaSourceId, sizeBytes: d.sizeBytes })));
  } catch {
    return; // offline or unreachable: unknown, change nothing
  }
  if (current !== user) return;
  for (const r of res) {
    const d = get(user, r.itemId);
    if (!d) continue;
    const serverState = r.state === 'ok' ? undefined : r.state;
    if (d.serverState !== serverState) patch(user, r.itemId, { serverState });
    // A play of an item the server no longer has can never be sent.
    if (r.state === 'removed') b.pending = b.pending.filter((p) => p.itemId !== r.itemId);
  }
  persist();
}

/** What runs for a user when they become the signed-in one (at start-up and after a switch). */
async function userStarted(user: string) {
  await checkServer(user);
  // Subtitles or artwork that didn't arrive last time.
  const b = buckets[user];
  for (const [id, m] of Object.entries(b?.meta ?? {}))
    if (get(user, id) && (m.subtitles.length || Object.values(m.images).some(Boolean))) void fetchExtras(user, id);
  void retryReleases(user);
  if (AppState.currentState === 'active') setPolling(true);
  else void pollRemux();
  await engine.syncPending();
}

let initing: Promise<void> | undefined;

const engine: VideoDownloadEngine = {
  init: async () => {
    if (!initing) {
      initing = (async () => {
        await load();
        configure();
        await reattach();
        try {
          await excludeFromBackup(root().uri);
        } catch {
          // best effort
        }
        // The library's own state (MMKV, Android) can be fetched again: keep it out of backup too.
        void excludeFromBackup(new fs.Directory(fs.Paths.document, 'mmkv').uri);
        setTimeout(() => void healFinished(), 5000);
        AppState.addEventListener('change', (s) => {
          setPolling(s === 'active');
          if (s !== 'active') return;
          void healFinished();
          void engine.syncPending();
        });
        // Another person signing in (or out) switches what the store shows.
        useSession.subscribe((s, prev) => {
          if (s.session?.userId !== prev.session?.userId && followUser() && current) void userStarted(current);
        });
        followUser();
        if (current) await userStarted(current);
      })();
      return initing;
    }
    await initing;
    // Called again (e.g. after signing in as someone else): follow the user.
    if (followUser() && current) await userStarted(current);
  },

  start: (itemId) =>
    startOne(itemId).catch((err) => {
      console.warn('Video downloads: start failed', itemId, err);
      return { ok: false, reason: 'failed' } as const;
    }),

  startMany: (itemIds) =>
    startMany(itemIds).catch((err) => {
      console.warn('Video downloads: start failed', err);
      return { ok: false, reason: 'failed' } as const;
    }),

  pause: async (itemId) => {
    const user = await me();
    if (!user) return;
    const d = get(user, itemId);
    if (!d || d.state === 'done' || d.state === 'failed' || d.state === 'paused') return;
    if (d.state === 'preparing') {
      // Stops asking the server; the job stays there (Resume carries on with it).
      patch(user, itemId, { state: 'paused' });
      persist();
      return;
    }
    try {
      await tasks.get(key(user, itemId))?.pause();
    } catch (err) {
      console.warn('Video downloads: could not pause', itemId, err);
      return;
    }
    patch(user, itemId, { state: 'paused' });
    persist();
  },

  resume: async (itemId) => {
    const user = await me();
    if (!user) return;
    const d = get(user, itemId);
    const m = buckets[user]?.meta[itemId];
    if (!d || !m || d.state === 'done') return;
    const task = tasks.get(key(user, itemId));
    const allow = useVideoDownloads.getState().allowMobileData;
    if (d.state === 'paused' && task && m.metered === allow) {
      try {
        await task.resume();
        patch(user, itemId, { state: d.bytesDownloaded > 0 ? 'downloading' : 'queued' });
        applyNetworkTo(user, itemId);
        persist();
        return;
      } catch (err) {
        console.warn('Video downloads: could not resume, starting again', itemId, err);
      }
    } else if (d.state !== 'paused' && d.state !== 'failed') return;
    if (m.remux) {
      if (d.state === 'failed') {
        // Start over: a fresh plan and a fresh job.
        await startOne(itemId);
        return;
      }
      // Paused while preparing (or held): back to asking the server; a ready file starts downloading.
      if (!task) {
        patch(user, itemId, { state: 'preparing' });
        persist();
        void pollRemux();
        return;
      }
      // Paused mid-file under the other mobile data rule: restart the file from the prepared copy.
      await launch(user, itemId);
      return;
    }
    // Failed, task gone, or started under the other mobile data rule: start again with a fresh address.
    const p = await planFor(itemId);
    if (p.ok && p.plan.url) m.url = stripQuery(p.plan.url);
    await launch(user, itemId);
  },

  cancel: async (itemId) => {
    const user = await me();
    if (!user) return;
    const k = key(user, itemId);
    const task = tasks.get(k);
    tasks.delete(k);
    if (task) await task.stop().catch(() => undefined);
    const taskId = buckets[user]?.meta[itemId]?.taskId;
    const job = buckets[user]?.meta[itemId]?.remux?.jobId;
    deleteItemFiles(user, itemId);
    drop(user, itemId);
    persist();
    if (taskId) release(taskId);
    if (job) void releaseJob(user, job);
  },

  remove: (itemId) => engine.cancel(itemId),

  /** The signed-in user's downloads only; other people's stay. */
  removeAll: async () => {
    const user = await me();
    if (!user) return;
    for (const [k, task] of [...tasks]) {
      if (!k.startsWith(`${user}/`)) continue;
      tasks.delete(k);
      await task.stop().catch(() => undefined);
    }
    const b = bucket(user);
    const jobs = Object.values(b.meta).map((m) => m.remux?.jobId).filter((j): j is string => !!j);
    b.downloads = {};
    b.meta = {};
    publish();
    for (const j of jobs) void releaseJob(user, j);
    try {
      const d = userDir(user);
      if (d.exists) d.delete();
    } catch (err) {
      console.warn('Video downloads: could not delete everything', err);
    }
    persist();
  },

  /** Phone-wide (it's about this phone's data plan). */
  setAllowMobileData: async (allow) => {
    await load();
    if (useVideoDownloads.getState().allowMobileData === allow) return;
    useVideoDownloads.setState({ allowMobileData: allow });
    try {
      Downloader.setConfig({ allowsCellularAccess: allow });
    } catch {
      // not linked in this build
    }
    persist();
    // A native task keeps the rule it started with. Turning mobile data on restarts only what's held for Wi-Fi
    // (or hasn't begun), so running downloads keep their bytes; turning it off restarts the running ones, so they
    // stop using mobile data. The signed-in user's only (a task needs their token). Paused ones restart when resumed.
    const user = current;
    const b = user ? buckets[user] : undefined;
    if (!user || !b) return;
    for (const d of Object.values(b.downloads)) {
      const m = b.meta[d.itemId];
      if (!m?.taskId || m.metered === allow) continue;
      const restart = allow
        ? d.state === 'waiting-wifi' || (d.state === 'queued' && d.bytesDownloaded === 0)
        : d.state === 'queued' || d.state === 'downloading' || d.state === 'waiting-wifi';
      if (restart) await launch(user, d.itemId);
    }
  },

  recordOfflinePlay: async ({ itemId, positionSeconds, finished, heardAt }) => {
    const user = await me();
    if (!user) return;
    const b = bucket(user);
    const d = b.downloads[itemId];
    const play: OfflinePlay = {
      itemId,
      mediaSourceId: d?.mediaSourceId ?? itemId,
      positionSeconds: Math.max(0, positionSeconds),
      finished,
      at: Date.now(),
      durationSeconds: d?.durationSeconds ?? 0,
      ...(heardAt !== undefined ? { heardAt } : {}),
    };
    b.pending = [...b.pending.filter((p) => p.itemId !== itemId), play];
    persist();
    // Try soon (if there's a connection it goes straight away; else it waits for the next try).
    if (syncSoonTimer) clearTimeout(syncSoonTimer);
    syncSoonTimer = setTimeout(() => void engine.syncPending(), 3000);
  },

  clearOfflinePlay: async (itemId) => {
    const user = await me();
    const b = user ? buckets[user] : undefined;
    if (!b || !b.pending.some((p) => p.itemId === itemId)) return;
    b.pending = b.pending.filter((p) => p.itemId !== itemId);
    persist();
  },

  setPlayingItem: async (itemId) => {
    const was = playing;
    playing = itemId;
    // Closed: its play (if one was recorded) can go now.
    if (was && !itemId) void engine.syncPending();
  },

  pendingOfflinePlay: async (itemId) => {
    const user = await me();
    return user ? buckets[user]?.pending.find((p) => p.itemId === itemId) : undefined;
  },

  syncPending: async () => {
    await me();
    if (syncing) return syncing;
    syncing = syncPendingNow()
      .catch((err) => console.warn('Video downloads: sync failed', err))
      .finally(() => {
        syncing = undefined;
      });
    return syncing;
  },

  freeSpace: () => freeSpace(),
};

registerVideoDownloadEngine(engine);
