// The video download engine in the web preview (contract: videoDownloads.ts). The browser has no background
// downloader, so downloads are faked the way song downloads are (downloads.ts): the plan is real (from the
// fixture server) and the file address is checked with one request (read no further), then progress runs for
// about 3 s and the item is "done" with localUri = the plan's address (the fixture serves the file), subtitles'
// localUri = their addresses and images = the plan's image addresses. Everything lives in memory for the
// session; offline plays are queued and sent with video.syncOfflinePlay like on phones. Downloads belong to the
// Jellyfin user who made them: signing in as someone else shows theirs (kept in memory per user id).
// A remux plan (MKV for iPhone) goes through 'preparing' against the fixture's emulated Twuanflix remux API
// (prepare, then status every 3 s), then downloads the prepared file the same fake way.
//
// Preview switches (browser localStorage, for screenshots):
//   twuanflix.preview.videoDownloadMs = how long a fake download takes (default 3000)
//   twuanflix.preview.network = 'cellular' → with mobile data off, downloads show "Waiting for Wi-Fi" until it's
//   turned on (or the key is removed and a download is resumed).
import { AppState } from 'react-native';
import * as Network from 'expo-network';
import { video, type OfflinePlay, type VideoDownloadPlan } from './jellyfin';
import { freeSpace } from './files';
import { queryClient } from './queryClient';
import { remuxFileUrl, twuanflix, twuanflixConfigured, TwuanflixError, type RemuxJob } from './twuanflix';
import { useSession } from './session';
import { registerVideoDownloadEngine, useVideoDownloads, type StartResult, type VideoDownload, type VideoDownloadEngine } from './videoDownloads';

const SPACE_MARGIN = 1024 ** 3;
const TICK_MS = 250;

const pref = (key: string): string | null => {
  try {
    return globalThis.localStorage?.getItem(`twuanflix.preview.${key}`) ?? null;
  } catch {
    return null;
  }
};
const fakeMs = () => Math.max(500, Number(pref('videoDownloadMs')) || 3000);
const onCellular = () => pref('network') === 'cellular';

let pending: OfflinePlay[] = [];
const timers = new Map<string, ReturnType<typeof setInterval>>();
/** The fake file address per `${userId}/${itemId}` (it carries that user's token). */
const urls = new Map<string, string>();
/** The signed-in user, and everyone else's downloads while someone else is signed in. */
let user: string | undefined;
const others = new Map<string, { downloads: Record<string, VideoDownload>; pending: OfflinePlay[] }>();
const urlKey = (id: string) => `${user}/${id}`;

/** Follows the signed-in user: stashes the last one's downloads and shows the new one's. */
function followUser() {
  const next = useSession.getState().session?.userId;
  if (next === user) return;
  if (user) others.set(user, { downloads: useVideoDownloads.getState().downloads, pending });
  for (const id of [...timers.keys()]) stopTimer(id);
  user = next;
  const saved = next ? others.get(next) : undefined;
  if (next) others.delete(next);
  pending = saved?.pending ?? [];
  useVideoDownloads.setState({ downloads: saved?.downloads ?? {} });
  for (const d of Object.values(saved?.downloads ?? {})) {
    if (d.state === 'downloading' || d.state === 'queued') run(d.itemId);
    else if (d.state === 'preparing') void pollRemux(d.itemId);
  }
  if (next) void engine.syncPending();
}

const get = (id: string) => useVideoDownloads.getState().downloads[id];
function patch(id: string, p: Partial<VideoDownload>) {
  useVideoDownloads.setState((st) => {
    const cur = st.downloads[id];
    return cur ? { downloads: { ...st.downloads, [id]: { ...cur, ...p } } } : st;
  });
}
function stopTimer(id: string) {
  const t = timers.get(id);
  if (t) clearInterval(t);
  timers.delete(id);
}

/** Runs (or continues) the fake transfer from the record's bytesDownloaded. */
function run(id: string) {
  stopTimer(id);
  const d = get(id);
  if (!d) return;
  if (onCellular() && !useVideoDownloads.getState().allowMobileData) {
    patch(id, { state: 'waiting-wifi' });
    return;
  }
  const total = d.bytesTotal > 0 ? d.bytesTotal : 1;
  const step = total / (fakeMs() / TICK_MS);
  patch(id, { state: 'downloading' });
  timers.set(
    id,
    setInterval(() => {
      const cur = get(id);
      if (!cur) return stopTimer(id);
      const bytes = Math.min(total, cur.bytesDownloaded + step);
      if (bytes < total) return patch(id, { bytesDownloaded: bytes });
      stopTimer(id);
      patch(id, { state: 'done', bytesDownloaded: total, bytesTotal: total, localUri: urls.get(urlKey(id)) });
      const r = remuxes.get(urlKey(id));
      remuxes.delete(urlKey(id));
      release(r?.jobId);
      void engine.syncPending();
    }, TICK_MS),
  );
}

async function streamBaseUrl(): Promise<string | undefined> {
  if (!twuanflixConfigured()) return undefined;
  try {
    return (await twuanflix.me()).videoUrl || undefined;
  } catch {
    return undefined;
  }
}

type Plan = VideoDownloadPlan;
const refusal = (err: unknown): 'not-allowed' | 'cant-save' | undefined =>
  err instanceof TwuanflixError ? (err.status === 403 ? 'not-allowed' : err.status === 503 || err.status === 404 ? 'cant-save' : undefined) : undefined;
const isRemux = (plan: Plan) => plan.kind === 'remux' && !!plan.remux;
const planBytes = (plan: Plan) => (isRemux(plan) ? plan.remux!.expectedBytes : plan.sizeBytes);
/** Per `${userId}/${itemId}`: the version to repackage and the server's job. */
const remuxes = new Map<string, { mediaSourceId: string; jobId?: string }>();
const remuxTimers = new Map<string, ReturnType<typeof setTimeout>>();
const release = (jobId: string | undefined) => {
  if (jobId) twuanflix.remuxRelease(jobId).catch(() => undefined); // 404 = already gone
};

/** One round for a preparing item: start the job or ask about it; ready → the fake transfer; repeats every 3 s. */
async function pollRemux(id: string) {
  const k = urlKey(id);
  remuxTimers.delete(k);
  const r = remuxes.get(k);
  if (!r || get(id)?.state !== 'preparing') return;
  let job: RemuxJob | undefined;
  try {
    job = r.jobId ? await twuanflix.remuxStatus(r.jobId) : await twuanflix.remuxPrepare(id, r.mediaSourceId);
  } catch (err) {
    if (err instanceof TwuanflixError && err.status === 404 && r.jobId) r.jobId = undefined; // forgotten: prepare again
    else if (refusal(err)) {
      patch(id, { state: 'failed' });
      return;
    }
    // else unreachable: next round
  }
  if (get(id)?.state !== 'preparing' || remuxes.get(k) !== r) {
    if (!get(id)) release(job?.jobId);
    return;
  }
  if (job) {
    r.jobId = job.jobId;
    if (job.state === 'ready' && job.url) {
      urls.set(k, remuxFileUrl(job.url));
      patch(id, { bytesTotal: job.sizeBytes || get(id)!.bytesTotal });
      await checkAndRun(id);
      return;
    }
    if (job.state === 'failed') {
      r.jobId = undefined;
      if (job.error !== 'busy') {
        release(job.jobId);
        patch(id, { state: 'failed' });
        return;
      }
    }
  }
  remuxTimers.set(k, setTimeout(() => void pollRemux(id), 3000));
}

/** Checks the file address answers (403/400/404 = failed), then runs the fake transfer. */
async function checkAndRun(id: string): Promise<boolean> {
  const url = urls.get(urlKey(id));
  try {
    if (!url) throw new Error('no address');
    // Only the answer matters: stop reading once the headers are in.
    const ctl = new AbortController();
    const res = await fetch(url, { signal: ctl.signal });
    ctl.abort();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch (err) {
    console.warn('Video downloads (preview): failed', id, err);
    patch(id, { state: 'failed' });
    return false;
  }
  if (get(id)) run(id);
  return true;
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

/** Creates the record and starts the fake transfer; a refused file address gives a 'failed' record. */
async function begin(itemId: string, plan: Plan): Promise<boolean> {
  const remux = isRemux(plan);
  const k = urlKey(itemId);
  release(remuxes.get(k)?.jobId);
  remuxes.delete(k);
  if (plan.url) urls.set(k, plan.url);
  else urls.delete(k);
  useVideoDownloads.setState((st) => ({
    downloads: {
      ...st.downloads,
      [itemId]: {
        itemId,
        mediaSourceId: plan.mediaSourceId,
        state: remux ? 'preparing' : 'queued',
        bytesDownloaded: 0,
        bytesTotal: planBytes(plan),
        sizeBytes: remux ? 0 : plan.sizeBytes,
        container: plan.container || 'mp4',
        durationSeconds: plan.durationSeconds,
        subtitles: plan.subtitles.map(({ url: u, ...s }) => ({ ...s, localUri: u })),
        audioTracks: plan.audioTracks,
        embeddedSubtitles: plan.embeddedSubtitles,
        segments: plan.segments,
        images: { ...plan.images },
        item: plan.item,
        addedAt: st.downloads[itemId]?.addedAt ?? Date.now(),
      },
    },
  }));
  if (remux) {
    remuxes.set(k, { mediaSourceId: plan.remux!.mediaSourceId });
    await pollRemux(itemId);
    return get(itemId)?.state !== 'failed';
  }
  return checkAndRun(itemId);
}

const busy = (d: VideoDownload | undefined) => !!d && d.state !== 'failed';

/** The item open in the player: its pending play is left alone until it closes. */
let playing: string | null = null;
async function syncPendingNow() {
  if (!pending.length || !user || useSession.getState().session?.userId !== user) return;
  const u = user;
  let synced = false;
  for (const p of [...pending]) {
    if (user !== u) return; // switched meanwhile
    if (p.itemId === playing) continue;
    let res: 'synced' | 'server-newer' | 'failed';
    try {
      res = await video.syncOfflinePlay(p); // may set p.heardAt; the record is kept in memory as is
    } catch {
      res = 'failed';
    }
    if (user !== u) return;
    if (res === 'synced') synced = true;
    if (res !== 'failed') pending = pending.filter((x) => x !== p);
  }
  if (synced) void queryClient.invalidateQueries({ queryKey: ['video'] });
}
let syncing: Promise<void> | undefined;
let initing: Promise<void> | undefined;

const engine: VideoDownloadEngine = {
  init: () =>
    (initing ??= (async () => {
      AppState.addEventListener('change', (s) => {
        if (s === 'active') void engine.syncPending();
      });
      // The browser's online/offline events: send offline plays when the connection is back.
      let online = true;
      try {
        Network.addNetworkStateListener((st) => {
          const now = st.isConnected !== false;
          if (now && !online) void engine.syncPending();
          online = now;
        });
      } catch {
        // not available
      }
      useSession.subscribe((s, prev) => {
        if (s.session?.userId !== prev.session?.userId) followUser();
      });
      followUser();
      await engine.syncPending();
    })()),

  start: async (itemId) => {
    followUser();
    if (!user) return { ok: false, reason: 'failed' };
    if (busy(get(itemId))) return { ok: true };
    const p = await planFor(itemId);
    if (!p.ok) return p.result;
    const free = await freeSpace();
    const need = p.plan.sizeBytes + SPACE_MARGIN;
    if (free < need) return { ok: false, reason: 'no-space', neededBytes: need, freeBytes: free };
    return (await begin(itemId, p.plan)) ? { ok: true } : { ok: false, reason: 'failed' };
  },

  startMany: async (itemIds) => {
    followUser();
    if (!user) return { ok: false, reason: 'failed' };
    const ids = [...new Set(itemIds)].filter((id) => !busy(get(id)));
    if (!ids.length) return { ok: true };
    const planned = await Promise.all(ids.map(async (id) => ({ id, p: await planFor(id) })));
    const ok = planned.filter((x): x is { id: string; p: { ok: true; plan: VideoDownloadPlan } } => x.p.ok);
    if (!ok.length) {
      const first = planned[0]?.p;
      return first && !first.ok ? first.result : { ok: false, reason: 'failed' };
    }
    const free = await freeSpace();
    const need = ok.reduce((n, x) => n + planBytes(x.p.plan), 0) + SPACE_MARGIN;
    if (free < need) return { ok: false, reason: 'no-space', neededBytes: need, freeBytes: free };
    let started = 0;
    for (const x of ok) if (await begin(x.id, x.p.plan)) started++;
    return started ? { ok: true } : { ok: false, reason: 'failed' };
  },

  pause: async (itemId) => {
    const d = get(itemId);
    if (!d || d.state === 'done' || d.state === 'failed') return;
    stopTimer(itemId);
    const t = remuxTimers.get(urlKey(itemId));
    if (t) clearTimeout(t);
    remuxTimers.delete(urlKey(itemId));
    patch(itemId, { state: 'paused' });
  },

  resume: async (itemId) => {
    const d = get(itemId);
    if (!d || d.state === 'done' || d.state === 'downloading') return;
    if (d.state === 'failed') {
      const p = await planFor(itemId);
      if (p.ok) await begin(itemId, p.plan);
      return;
    }
    // Paused while the server was still preparing: carry on asking.
    if (remuxes.has(urlKey(itemId)) && !urls.has(urlKey(itemId))) {
      patch(itemId, { state: 'preparing' });
      void pollRemux(itemId);
      return;
    }
    run(itemId);
  },

  cancel: async (itemId) => {
    stopTimer(itemId);
    urls.delete(urlKey(itemId));
    const k = urlKey(itemId);
    release(remuxes.get(k)?.jobId);
    remuxes.delete(k);
    const t = remuxTimers.get(k);
    if (t) clearTimeout(t);
    remuxTimers.delete(k);
    useVideoDownloads.setState((st) => {
      const downloads = { ...st.downloads };
      delete downloads[itemId];
      return { downloads };
    });
  },

  remove: (itemId) => engine.cancel(itemId),

  /** The signed-in user's downloads only. */
  removeAll: async () => {
    for (const id of [...timers.keys()]) stopTimer(id);
    for (const k of [...urls.keys()]) if (k.startsWith(`${user}/`)) urls.delete(k);
    for (const [k, r] of [...remuxes]) {
      if (!k.startsWith(`${user}/`)) continue;
      release(r.jobId);
      remuxes.delete(k);
      const t = remuxTimers.get(k);
      if (t) clearTimeout(t);
      remuxTimers.delete(k);
    }
    useVideoDownloads.setState({ downloads: {} });
  },

  setAllowMobileData: async (allow) => {
    useVideoDownloads.setState({ allowMobileData: allow });
    for (const d of Object.values(useVideoDownloads.getState().downloads)) {
      if (allow && d.state === 'waiting-wifi') run(d.itemId);
      else if (!allow && onCellular() && (d.state === 'downloading' || d.state === 'queued')) {
        stopTimer(d.itemId);
        patch(d.itemId, { state: 'waiting-wifi' });
      }
    }
  },

  recordOfflinePlay: async ({ itemId, positionSeconds, finished, heardAt }) => {
    followUser();
    if (!user) return;
    const d = get(itemId);
    pending = [
      ...pending.filter((p) => p.itemId !== itemId),
      { itemId, mediaSourceId: d?.mediaSourceId ?? itemId, positionSeconds: Math.max(0, positionSeconds), finished, at: Date.now(), durationSeconds: d?.durationSeconds ?? 0, ...(heardAt !== undefined ? { heardAt } : {}) },
    ];
    setTimeout(() => void engine.syncPending(), 3000);
  },

  clearOfflinePlay: async (itemId) => {
    pending = pending.filter((p) => p.itemId !== itemId);
  },

  setPlayingItem: async (itemId) => {
    const was = playing;
    playing = itemId;
    if (was && !itemId) void engine.syncPending();
  },

  pendingOfflinePlay: async (itemId) => {
    followUser();
    return pending.find((p) => p.itemId === itemId);
  },

  syncPending: async () => {
    if (syncing) return syncing;
    syncing = syncPendingNow()
      .catch((err) => console.warn('Video downloads (preview): sync failed', err))
      .finally(() => {
        syncing = undefined;
      });
    return syncing;
  },

  freeSpace: () => freeSpace(),
};

registerVideoDownloadEngine(engine);
