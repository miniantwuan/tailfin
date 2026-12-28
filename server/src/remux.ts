// Remux jobs: ffmpeg turns a file the iPhone can't play as it is (mostly MKV) into a faststart MP4 on
// this server's disk; the phone then downloads it from /dl (routes/downloads.ts) and releases it.
//
// - Source: GET {JELLYFIN_URL}/Items/{mediaSourceId}/Download as the viewer (LibraryController.GetDownload,
//   10.9-10.11: the original file with range support, needs "Allow media downloading"). ffmpeg reads it
//   through a loopback proxy on this server that adds the viewer's token, so the token is never in
//   ffmpeg's command line (visible in ps) or its error messages, and ffmpeg can still seek (MP4 sources
//   with the index at the end need that).
// - At most REMUX_MAX_JOBS ffmpeg processes; later jobs wait (state 'preparing'). Before a job starts,
//   the disk must have its expected size plus REMUX_RESERVE_GB free, counting what running jobs still
//   have to write; otherwise it fails as 'busy'.
// - Files are written as video.mp4.part and renamed when ffmpeg finishes. Deleted on release (DELETE),
//   REMUX_KEEP_HOURS after they're ready, and at start-up (jobs live in memory only: after a restart the
//   phone gets 404 and prepares again).
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { config, features } from './config.js';
import { requestJson, UpstreamError } from './http.js';
import { normalizeId, type TwuanflixUser } from './jellyfin.js';
import { ffmpegArgs, remuxPlan, type JfMediaSource, type RemuxPlan } from './remuxPlan.js';

export type RemuxState = 'preparing' | 'ready' | 'failed';
export type RemuxError = 'unsupported' | 'busy' | 'failed';

/** What the API answers (POST/GET /api/downloads/remux). */
export interface RemuxJobView {
  jobId: string;
  state: RemuxState;
  sizeBytes?: number;
  /** The finished file, without the token (the phone adds ?ApiKey=). */
  url?: string;
  error?: RemuxError;
}

interface Job {
  id: string;
  userId: string;
  key: string;
  itemId: string;
  mediaSourceId: string;
  state: RemuxState;
  error?: RemuxError;
  plan?: RemuxPlan;
  /** Only while waiting or running: the viewer's token, to fetch the source. Never logged. */
  token?: string;
  createdAt: number;
  doneAt?: number;
  sizeBytes?: number;
  proc?: ChildProcess;
  running?: boolean;
  /** Secret path of this job on the loopback source proxy. */
  sourceKey?: string;
}

/** Most jobs one person can have (waiting, running or ready) before new ones fail as 'busy'. */
const MAX_PER_USER = 40;
/** Failed jobs are kept this long so a polling phone sees why, then forgotten. */
const FAILED_KEEP_MS = 60 * 60_000;
/** A remux still running after this long is stopped (a 4K film over the LAN takes minutes). */
const MAX_RUN_MS = 3 * 60 * 60_000;

const jobs = new Map<string, Job>();
const byKey = new Map<string, string>();
const queue: string[] = [];
/** Concurrent POSTs for the same file share one lookup. */
const pending = new Map<string, Promise<Job>>();
let log: { info: (o: object, m?: string) => void; warn: (o: object, m?: string) => void } = console;

export const remuxDir = () => path.resolve(config.remuxDir ?? path.join(config.dataDir, 'remux'));
const jobDir = (id: string) => path.join(remuxDir(), id);
export const jobFile = (id: string) => path.join(jobDir(id), 'video.mp4');

// ---- Start-up ----

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(cmd, args, { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout))),
  );
}

/**
 * Checks ffmpeg (it runs, and has the AAC and E-AC-3 encoders), clears files left from before a restart,
 * and turns on features.remux when REMUX_PUBLIC_URL is set too. Never throws.
 */
export async function initRemux(logger?: typeof log): Promise<boolean> {
  if (logger) log = logger;
  features.remux = false;
  try {
    await run(config.ffmpegPath, ['-hide_banner', '-version']);
    const encoders = await run(config.ffmpegPath, ['-hide_banner', '-encoders']);
    if (!/\beac3\b/.test(encoders) || !/\baac\b/.test(encoders)) {
      log.warn({}, 'remux off: this ffmpeg has no AAC or E-AC-3 encoder');
      return false;
    }
  } catch {
    log.info({ ffmpeg: config.ffmpegPath }, 'remux off: ffmpeg not found');
    return false;
  }
  if (!config.remuxPublicUrl) {
    log.info({}, 'remux off: REMUX_PUBLIC_URL is not set');
    return false;
  }
  try {
    const dir = remuxDir();
    fs.mkdirSync(dir, { recursive: true });
    // Only our own job folders (32 hex characters), in case REMUX_DIR points somewhere shared.
    for (const name of fs.readdirSync(dir)) {
      if (/^[0-9a-f]{32}$/.test(name)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    }
    fs.accessSync(dir, fs.constants.W_OK);
  } catch (err) {
    log.warn({ err: String(err) }, 'remux off: the remux folder is not writable');
    return false;
  }
  await startSourceProxy();
  startSweeper();
  features.remux = true;
  return true;
}

// ---- Loopback source proxy (ffmpeg -> here -> Jellyfin, with the viewer's token added) ----

let proxyBase = '';

function startSourceProxy(): Promise<void> {
  if (proxyBase) return Promise.resolve();
  const server = http.createServer(async (req, res) => {
    const key = req.url?.match(/^\/src\/([0-9a-f]{48})$/)?.[1];
    const job = key ? [...jobs.values()].find((j) => j.sourceKey === key && j.running && j.token) : undefined;
    if (!job || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(404).end();
      return;
    }
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    try {
      const up = await fetch(`${config.jellyfinUrl}/Items/${job.mediaSourceId}/Download`, {
        method: req.method,
        headers: {
          // Only the token: a Device or Version different from the phone's would rename the phone's entry
          // in Jellyfin's dashboard (AuthorizationContext updates the token's device, 10.9-10.11).
          Authorization: `MediaBrowser Token="${job.token}"`,
          ...(req.headers.range ? { Range: req.headers.range } : {}),
        },
        signal: abort.signal,
      });
      const headers: Record<string, string> = {};
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
        const v = up.headers.get(h);
        if (v) headers[h] = v;
      }
      res.writeHead(up.status, headers);
      if (!up.body || req.method === 'HEAD') return void res.end();
      Readable.fromWeb(up.body as any).on('error', () => res.destroy()).pipe(res);
    } catch {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      proxyBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      server.unref();
      resolve();
    }),
  );
}

// ---- Jobs ----

export function view(job: Job): RemuxJobView {
  return {
    jobId: job.id,
    state: job.state,
    ...(job.error ? { error: job.error } : {}),
    ...(job.state === 'ready' ? { sizeBytes: job.sizeBytes, url: `${config.remuxPublicUrl}/${job.id}/video.mp4` } : {}),
  };
}

/** The job if it exists and belongs to this user (others get undefined, like an unknown id). */
export function jobFor(user: TwuanflixUser, jobId: string): Job | undefined {
  const job = jobs.get(jobId);
  return job && job.userId === user.id ? job : undefined;
}

function newJob(user: TwuanflixUser, key: string, itemId: string, mediaSourceId: string, failed?: RemuxError): Job {
  const job: Job = {
    id: randomBytes(16).toString('hex'),
    userId: user.id,
    key,
    itemId,
    mediaSourceId,
    state: failed ? 'failed' : 'preparing',
    error: failed,
    createdAt: Date.now(),
    doneAt: failed ? Date.now() : undefined,
  };
  jobs.set(job.id, job);
  byKey.set(key, job.id);
  return job;
}

interface ItemDto {
  Id: string;
  CanDownload?: boolean;
  MediaSources?: JfMediaSource[];
}

/**
 * Prepares (or finds) the remux of one version of a movie or episode for this user. Idempotent per
 * user + media source: an existing waiting, running or ready job is returned as it is; a failed one is
 * tried again. Looks the item up as the user (GET /Items/{id}?userId=&Fields=MediaSources,CanDownload,
 * 10.9+), so it respects their library access; throws UpstreamError 404 when they can't see it and
 * 403 when their account may not download.
 */
export async function prepare(user: TwuanflixUser, itemId: string, mediaSourceId: string): Promise<RemuxJobView> {
  const msId = normalizeId(mediaSourceId);
  const key = `${user.id}:${msId}`;
  const existing = jobs.get(byKey.get(key) ?? '');
  if (existing && existing.state !== 'failed') {
    if (existing.state === 'preparing') existing.token = user.token; // the newest sign-in fetches the source
    return view(existing);
  }
  let p = pending.get(key);
  if (!p) {
    p = create(user, normalizeId(itemId), msId, key).finally(() => pending.delete(key));
    pending.set(key, p);
  }
  return view(await p);
}

async function create(user: TwuanflixUser, itemId: string, msId: string, key: string): Promise<Job> {
  const old = byKey.get(key);
  if (old) forget(jobs.get(old)!);
  const mine = [...jobs.values()].filter((j) => j.userId === user.id && j.state !== 'failed').length;
  if (mine >= MAX_PER_USER) return newJob(user, key, itemId, msId, 'busy');

  const qs = new URLSearchParams({ userId: user.id, Fields: 'MediaSources,CanDownload' });
  const item = await requestJson<ItemDto>('Jellyfin', `${config.jellyfinUrl}/Items/${itemId}?${qs}`, {
    headers: { Authorization: `MediaBrowser Token="${user.token}"` },
  });
  const src = item.MediaSources?.find((s) => normalizeId(s.Id) === msId);
  if (!src) throw new UpstreamError('Jellyfin', 404, 'That version of the video was not found');
  // BaseItem.CanDownload(user): a single file on disk and the user's "Allow media downloading".
  if (item.CanDownload === false) throw new UpstreamError('Jellyfin', 403, 'This account may not download videos');
  const plan = remuxPlan(src);
  if (!plan) return newJob(user, key, itemId, msId, 'unsupported');
  const job = newJob(user, key, itemId, msId);
  job.plan = plan;
  job.token = user.token;
  queue.push(job.id);
  pump();
  return job;
}

/** Stops the job if it runs, deletes its file and forgets it. */
export function release(job: Job) {
  forget(job);
  pump();
}

function forget(job: Job) {
  jobs.delete(job.id);
  if (byKey.get(job.key) === job.id) byKey.delete(job.key);
  const q = queue.indexOf(job.id);
  if (q >= 0) queue.splice(q, 1);
  job.token = undefined;
  if (job.proc && job.proc.exitCode === null) job.proc.kill('SIGKILL');
  fs.rm(jobDir(job.id), { recursive: true, force: true }, () => {});
}

const runningJobs = () => [...jobs.values()].filter((j) => j.running);

function pump() {
  while (queue.length && runningJobs().length < config.remuxMaxJobs) {
    const job = jobs.get(queue.shift()!);
    if (job) void start(job);
  }
}

function fail(job: Job, error: RemuxError) {
  job.state = 'failed';
  job.error = error;
  job.doneAt = Date.now();
  job.token = undefined;
  job.running = false;
  job.proc = undefined;
  fs.rm(jobDir(job.id), { recursive: true, force: true }, () => {});
}

/** Bytes still to be written by running jobs (their estimate minus what's on disk). */
function stillToWrite(except: Job): number {
  let n = 0;
  for (const j of runningJobs()) {
    if (j === except) continue;
    let written = 0;
    try {
      written = fs.statSync(jobFile(j.id) + '.part').size;
    } catch {}
    n += Math.max(0, (j.plan?.expectedBytes ?? 0) - written);
  }
  return n;
}

async function start(job: Job) {
  job.running = true;
  const plan = job.plan!;
  try {
    const st = await fs.promises.statfs(remuxDir());
    const free = st.bavail * st.bsize;
    const need = plan.expectedBytes * 1.05 + config.remuxReserveGb * 1024 ** 3 + stillToWrite(job);
    if (free < need) {
      log.warn({ jobId: job.id, freeGb: +(free / 1024 ** 3).toFixed(1), needGb: +(need / 1024 ** 3).toFixed(1) }, 'remux: not enough disk space');
      fail(job, 'busy');
      return pump();
    }
    await fs.promises.mkdir(jobDir(job.id), { recursive: true });
  } catch (err) {
    log.warn({ jobId: job.id, err: String(err) }, 'remux: could not start');
    fail(job, 'failed');
    return pump();
  }
  if (!jobs.has(job.id)) return pump(); // released meanwhile

  job.sourceKey = randomBytes(24).toString('hex');
  const part = jobFile(job.id) + '.part';
  const proc = spawn(config.ffmpegPath, ffmpegArgs(plan, `${proxyBase}/src/${job.sourceKey}`, part), { stdio: ['ignore', 'ignore', 'pipe'] });
  job.proc = proc;
  let stderr = '';
  proc.stderr!.on('data', (c) => (stderr = (stderr + c).slice(-2000)));
  const timer = setTimeout(() => proc.kill('SIGKILL'), MAX_RUN_MS);
  const started = Date.now();
  proc.on('error', () => {}); // reported through 'close'
  proc.on('close', (code) => {
    clearTimeout(timer);
    if (!jobs.has(job.id) || jobs.get(job.id) !== job) return pump(); // released while running
    if (code === 0) {
      try {
        fs.renameSync(part, jobFile(job.id));
        job.sizeBytes = fs.statSync(jobFile(job.id)).size;
        job.state = 'ready';
        job.doneAt = Date.now();
        job.token = undefined;
        job.running = false;
        job.proc = undefined;
        log.info({ jobId: job.id, seconds: Math.round((Date.now() - started) / 1000), sizeBytes: job.sizeBytes }, 'remux ready');
      } catch (err) {
        log.warn({ jobId: job.id, err: String(err) }, 'remux: could not finish the file');
        fail(job, 'failed');
      }
    } else {
      // ffmpeg's messages name only the loopback address (no token); drop that too.
      const tail = stderr.replaceAll(proxyBase, '').replace(/[0-9a-f]{48}/g, '…').trim().split('\n').slice(-5).join(' | ');
      log.warn({ jobId: job.id, code, ffmpeg: tail }, 'remux failed');
      fail(job, 'failed');
    }
    pump();
  });
}

// ---- Clean-up ----

let sweeper: NodeJS.Timeout | undefined;
function startSweeper() {
  if (sweeper) return;
  const keepMs = config.remuxKeepHours * 3600_000;
  const every = Math.max(1000, Math.min(10 * 60_000, keepMs / 4));
  sweeper = setInterval(() => {
    const now = Date.now();
    for (const job of [...jobs.values()]) {
      const age = now - (job.doneAt ?? job.createdAt);
      if (job.state === 'ready' && age > keepMs) forget(job);
      else if (job.state === 'failed' && age > Math.min(FAILED_KEEP_MS, keepMs)) forget(job);
      // A job that never got to run in all that time (a stuck queue) goes too.
      else if (job.state === 'preparing' && !job.running && now - job.createdAt > keepMs) forget(job);
    }
    pump();
  }, every);
  sweeper.unref();
}
