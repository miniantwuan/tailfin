// Automatic error reports from the app, filed as GitHub issues.
//
// The app sends an error (message, stack, build, screen). The server strips anything
// personal, groups repeats of the same error onto one issue, and limits how often it
// writes to GitHub. Reports never block or fail the app: the answer is always 202.
import { APP_NAME } from '../brand.js';
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config, features } from '../config.js';
import { db } from '../db.js';
import { requestJson, UpstreamError } from '../http.js';
import { serverVersionLabel } from '../version.js';

const ReportBody = z.object({
  message: z.string().max(2000),
  stack: z.string().max(8000).optional().default(''),
  kind: z.enum(['error', 'promise', 'render']).default('error'),
  fatal: z.boolean().default(false),
  screen: z.string().max(200).optional(),
  version: z.string().max(40).optional(),
  build: z.string().max(40).optional(),
  platform: z.string().max(20).optional(),
  osVersion: z.string().max(40).optional(),
  /** Random id made on the phone, only used to count how many devices see an error. */
  deviceId: z.string().max(64).optional(),
  /** When the error happened, if it was saved on the phone and sent later. */
  at: z.string().max(40).optional(),
});
type Report = z.infer<typeof ReportBody>;

interface Row {
  fingerprint: string;
  issue_number: number | null;
  title: string;
  count: number;
  devices: string;
  last_commented_at: string | null;
}

const HOUR = 3_600_000;
const PER_DEVICE_PER_HOUR = 20;
const GITHUB_WRITES_PER_HOUR = 10;
const COMMENT_EVERY_MS = 6 * HOUR;
const MAX_DEVICES_TRACKED = 50;

// ---------- Privacy ----------

/** Remove anything that could identify a person or unlock a server. */
export function scrub(text: string, userName?: string): string {
  let out = text
    .replace(/\b(api_key|apikey|access_token|token|x-emby-token|x-api-key|playsessionid|userid|deviceid|password|pw)=([^&\s"'<>]+)/gi, '$1=[removed]')
    .replace(/\bBearer\s+[^\s"']+/gi, 'Bearer [removed]')
    .replace(/\b(MediaBrowser|Emby)\s+[^\n]*Token="[^"]*"/gi, '$1 [removed]')
    .replace(/https?:\/\/[^/\s"')]+/gi, '[server]')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, '[ip]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/\b[0-9a-f]{24,}\b/gi, '[id]')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '[id]');
  if (userName && userName.length >= 3) {
    out = out.replace(new RegExp(userName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '[user]');
  }
  return out;
}

/** Same error = same message shape + same named top functions, ignoring numbers and line positions. */
export function fingerprint(message: string, stack: string): string {
  const shape = message.replace(/\[[a-z]+\]/g, '').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 200);
  const frames = stack
    .split('\n')
    .map((l) => l.match(/^\s*at\s+([^\s(]+)/)?.[1])
    // Release builds shorten most function names (t, Bo…) differently each build; skip those so a
    // bug that survives an update stays on the same issue.
    .filter((f): f is string => Boolean(f) && f!.length > 3 && f !== 'anonymous' && !f!.startsWith('?anon'))
    .slice(0, 3)
    .join('>');
  return createHash('sha1').update(`${shape}|${frames}`).digest('hex').slice(0, 16);
}

// ---------- Limits (in memory; they reset when the server restarts, which is fine) ----------

const deviceHits = new Map<string, number[]>();
let githubWrites: number[] = [];

function allowDevice(id: string): boolean {
  const now = Date.now();
  const hits = (deviceHits.get(id) ?? []).filter((t) => now - t < HOUR);
  if (hits.length >= PER_DEVICE_PER_HOUR) return false;
  hits.push(now);
  deviceHits.set(id, hits);
  return true;
}

function allowGithubWrite(): boolean {
  const now = Date.now();
  githubWrites = githubWrites.filter((t) => now - t < HOUR);
  if (githubWrites.length >= GITHUB_WRITES_PER_HOUR) return false;
  githubWrites.push(now);
  return true;
}

// ---------- GitHub ----------

/** Any call to this repository's GitHub REST API (`path` starts after /repos/{owner}/{repo}). */
export function githubApi<T>(method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, body?: unknown): Promise<T> {
  return requestJson<T>('GitHub', `${config.githubApiUrl}/repos/${config.githubRepo}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${config.githubToken}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'twuanflix-server',
    },
    body,
  });
}

/** POST to this repository's GitHub API (issues and comments). */
export function github<T>(path: string, body: unknown): Promise<T> {
  return githubApi<T>('POST', path, body);
}

function details(r: Report, count?: number): string {
  const lines = [
    `**What happened:** ${r.message}`,
    `**Type:** ${r.kind === 'render' ? 'screen crashed' : r.kind === 'promise' ? 'background task failed' : 'app error'}${r.fatal ? ' · **closed the app**' : ''}`,
    r.screen ? `**Screen:** \`${r.screen}\`` : null,
    `**Build:** ${r.version ?? '?'} (${r.build ?? '?'}) · ${r.platform ?? '?'} ${r.osVersion ?? ''}`.trim(),
    `**Server:** ${serverVersionLabel}`,
    r.at ? `**When:** ${r.at}` : null,
    count ? `**Seen:** ${count} times` : null,
    '',
    '<details><summary>Stack</summary>',
    '',
    '```',
    r.stack || '(none)',
    '```',
    '</details>',
  ];
  return lines.filter((l) => l !== null).join('\n');
}

async function fileOrUpdate(r: Report, fp: string, log: FastifyInstance['log']) {
  const now = new Date().toISOString();
  const existing = db.prepare('SELECT * FROM error_reports WHERE fingerprint = ?').get(fp) as Row | undefined;
  const title = `[auto] ${r.message.split('\n')[0].slice(0, 90)}`;

  let devices: string[] = existing ? JSON.parse(existing.devices) : [];
  if (r.deviceId && !devices.includes(r.deviceId) && devices.length < MAX_DEVICES_TRACKED) devices = [...devices, r.deviceId];

  if (!existing) {
    db.prepare('INSERT INTO error_reports (fingerprint, title, devices) VALUES (?, ?, ?)').run(fp, title, JSON.stringify(devices));
  } else {
    db.prepare("UPDATE error_reports SET count = count + 1, devices = ?, last_seen = datetime('now') WHERE fingerprint = ?").run(
      JSON.stringify(devices),
      fp,
    );
  }
  const row = db.prepare('SELECT * FROM error_reports WHERE fingerprint = ?').get(fp) as unknown as Row;

  const createIssue = async () => {
    if (!allowGithubWrite()) return false;
    const issue = await github<{ number: number }>('/issues', {
      title,
      body: `${details(r)}\n\n_Filed automatically by the ${APP_NAME} server. Repeats of this error are added here as comments._`,
      labels: ['auto-report', r.platform ?? 'unknown'],
    });
    db.prepare('UPDATE error_reports SET issue_number = ?, last_commented_at = ? WHERE fingerprint = ?').run(issue.number, now, fp);
    log.info({ issue: issue.number, fp }, 'error report filed');
    return true;
  };

  if (!row.issue_number) return createIssue();

  // Repeat of a known error: add a comment now and then, not every time.
  const last = row.last_commented_at ? Date.parse(row.last_commented_at) : 0;
  if (Date.now() - last < COMMENT_EVERY_MS || !allowGithubWrite()) return false;
  try {
    await github(`/issues/${row.issue_number}/comments`, {
      body: `Seen again. ${row.count} times in total on ${devices.length} device${devices.length === 1 ? '' : 's'}.\n\n${details(r)}`,
    });
    db.prepare('UPDATE error_reports SET last_commented_at = ? WHERE fingerprint = ?').run(now, fp);
    return true;
  } catch (err) {
    // The issue was deleted or moved: start a fresh one.
    if (err instanceof UpstreamError && (err.status === 404 || err.status === 410)) {
      db.prepare('UPDATE error_reports SET issue_number = NULL WHERE fingerprint = ?').run(fp);
      return createIssue();
    }
    throw err;
  }
}

let filing: Promise<unknown> = Promise.resolve();

export async function reportRoutes(app: FastifyInstance) {
  app.post('/api/reports', async (req, reply) => {
    const raw = ReportBody.parse(req.body);
    const userName = req.user?.name;
    const r: Report = {
      ...raw,
      message: scrub(raw.message, userName).slice(0, 500),
      stack: scrub(raw.stack, userName)
        .split('\n')
        .slice(0, 25)
        .join('\n'),
      screen: raw.screen ? scrub(raw.screen, userName) : undefined,
    };
    reply.code(202);
    // Always in the server log (already scrubbed), so a report can be read there when GitHub filing is off.
    req.log.info({ report: { message: r.message, stack: r.stack.split('\n').slice(0, 6).join(' | '), build: raw.build } }, 'error report received');
    if (!features.errorReports) return { received: true, filed: false };
    if (!allowDevice(r.deviceId ?? req.user!.id)) return { received: true, filed: false };
    try {
      // One at a time: two copies of the same report arriving together would otherwise both open an issue.
      const run = filing.then(() => fileOrUpdate(r, fingerprint(r.message, r.stack), req.log));
      filing = run.catch(() => undefined);
      const filed = await run;
      return { received: true, filed };
    } catch (err) {
      req.log.warn({ err }, 'could not file error report');
      return { received: true, filed: false };
    }
  });
}
