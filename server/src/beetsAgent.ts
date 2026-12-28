// Beets from the browser: the admin page queues a job here, and the beets helper (tools/beets/agent.py,
// running next to beets) asks for the next one, runs it and sends the result back.
//
// The helper calls the server, never the other way round: the beets machine needs no open port and the
// server needs no route to it (the same direction the librarian already uses, with the same secret).
//
// Only the actions listed in ACTIONS exist. The server never sends a command line: it sends an action
// name and checked arguments, and the helper builds the command itself from its own fixed list. Every
// action here only reads. Anything that would change music files or the beets database is not here yet;
// when it comes it needs its own preview-then-confirm step (see docs/DECISIONS.md).
import { z } from 'zod';
import { db } from './db.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS beets_jobs (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    action       TEXT NOT NULL,
    args         TEXT NOT NULL,              -- JSON object
    status       TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
    requested_by TEXT NOT NULL,
    created_at   INTEGER NOT NULL,           -- ms since 1970
    started_at   INTEGER,
    finished_at  INTEGER,
    output       TEXT                        -- what the helper printed, or why it failed
  );
`);

/** What the page may ask for. Titles and blurbs are the page's wording (DESIGN.md §5). */
export const ACTIONS = {
  search: {
    title: 'Search the beets library',
    args: z.object({
      kind: z.enum(['albums', 'songs']).default('albums'),
      // A beets query ("artist:nirvana year:1991.."). Read by `beet ls` only; never part of a shell line.
      query: z.string().trim().min(1).max(200),
    }),
  },
  'tag-scan': { title: 'Tag scan', args: z.object({}) },
  'librarian-preview': { title: 'What the librarian would tag next', args: z.object({}) },
  log: { title: 'Librarian log', args: z.object({ name: z.enum(['librarian', 'import']).default('librarian') }) },
} as const;
export type Action = keyof typeof ACTIONS;
export const isAction = (a: string): a is Action => Object.hasOwn(ACTIONS, a);

const MAX_OUTPUT = 400_000; // characters kept per job
const QUEUE_LIMIT = 20;
const PICKUP_MS = 15 * 60_000; // a queued job nobody collects
const RUN_MS = 60 * 60_000; // a running job that never reports back
const KEEP = 50; // finished jobs kept

export interface JobRow {
  id: number;
  action: Action;
  args: string;
  status: 'queued' | 'running' | 'done' | 'failed';
  requested_by: string;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  output: string | null;
}

const fail = (id: number, why: string) =>
  db.prepare("UPDATE beets_jobs SET status = 'failed', finished_at = ?, output = ? WHERE id = ? AND status IN ('queued', 'running')").run(Date.now(), why, id);

/** Gives up on jobs that were never collected or never finished, and trims old ones. */
function tidy(now = Date.now()) {
  for (const j of db.prepare("SELECT id, status, created_at, started_at FROM beets_jobs WHERE status IN ('queued', 'running')").all() as unknown as JobRow[]) {
    if (j.status === 'queued' && now - j.created_at > PICKUP_MS) fail(j.id, "The beets helper didn't pick this up. Check that it is running.");
    if (j.status === 'running' && now - (j.started_at ?? j.created_at) > RUN_MS) fail(j.id, 'The beets helper never sent a result.');
  }
  db.prepare("DELETE FROM beets_jobs WHERE status IN ('done', 'failed') AND id NOT IN (SELECT id FROM beets_jobs ORDER BY id DESC LIMIT ?)").run(KEEP);
}

export class QueueFullError extends Error {}

// Helpers waiting for work (long poll): woken as soon as a job is queued.
const waiters = new Set<() => void>();

export function queueJob(action: Action, args: object, requestedBy: string): JobRow {
  tidy();
  const waiting = (db.prepare("SELECT COUNT(*) AS n FROM beets_jobs WHERE status IN ('queued', 'running')").get() as { n: number }).n;
  if (waiting >= QUEUE_LIMIT) throw new QueueFullError();
  const { lastInsertRowid } = db
    .prepare('INSERT INTO beets_jobs (action, args, requested_by, created_at) VALUES (?, ?, ?, ?)')
    .run(action, JSON.stringify(args), requestedBy, Date.now());
  for (const wake of [...waiters]) wake();
  return getJob(Number(lastInsertRowid))!;
}

export const getJob = (id: number) => db.prepare('SELECT * FROM beets_jobs WHERE id = ?').get(id) as unknown as JobRow | undefined;

export function recentJobs(): JobRow[] {
  tidy();
  return db.prepare('SELECT * FROM beets_jobs ORDER BY id DESC LIMIT ?').all(KEEP) as unknown as JobRow[];
}

/** What the page shows for a job. The output is left out of lists (it can be long). */
export function jobToApi(j: JobRow, withOutput = false) {
  return {
    id: j.id,
    action: j.action,
    title: ACTIONS[j.action]?.title ?? j.action,
    args: JSON.parse(j.args) as Record<string, unknown>,
    status: j.status,
    requestedBy: j.requested_by,
    createdAt: new Date(j.created_at).toISOString(),
    ...(j.started_at ? { startedAt: new Date(j.started_at).toISOString() } : {}),
    ...(j.finished_at ? { finishedAt: new Date(j.finished_at).toISOString() } : {}),
    ...(withOutput ? { output: j.output ?? '' } : {}),
  };
}

// ---------- The helper's side ----------

/** What the helper says about itself and beets each time it asks for work. Shown on the page as is. */
export const AgentStatus = z.object({
  agent: z.string().max(40).optional(), // the helper's version
  host: z.string().max(100).optional(),
  beets: z.string().max(200).optional(), // "beets version 2.14.1"
  stats: z.record(z.string().max(60), z.string().max(200)).optional(), // from `beet stats`
  timer: z.object({ active: z.string().max(40).optional(), last: z.string().max(80).optional(), next: z.string().max(80).optional() }).optional(),
  lastRun: z.string().max(500).optional(), // newest summary line of the librarian's log
  problems: z.array(z.string().max(300)).max(20).optional(),
});
export type AgentStatus = z.infer<typeof AgentStatus>;

let lastSeen: { at: number; status: AgentStatus } | undefined;

export function agentSeen(status: AgentStatus) {
  lastSeen = { at: Date.now(), status };
}

/** The helper asks again within about 30 s when idle, so 90 s of silence means it has stopped. */
export function agentState() {
  if (!lastSeen) return { connected: false as const };
  const running = (db.prepare("SELECT COUNT(*) AS n FROM beets_jobs WHERE status = 'running'").get() as { n: number }).n > 0;
  return { connected: running || Date.now() - lastSeen.at < 90_000, lastSeen: new Date(lastSeen.at).toISOString(), ...lastSeen.status };
}

/**
 * The next queued job, marked running. One helper runs one job at a time, so when it asks for work any
 * job still marked running was lost (the helper restarted): it is failed here rather than left hanging.
 */
export function takeJob(): JobRow | undefined {
  tidy();
  for (const j of db.prepare("SELECT id FROM beets_jobs WHERE status = 'running'").all() as { id: number }[]) {
    fail(j.id, 'The beets helper restarted before this finished. Run it again.');
  }
  const next = db.prepare("SELECT id FROM beets_jobs WHERE status = 'queued' ORDER BY id LIMIT 1").get() as { id: number } | undefined;
  if (!next) return undefined;
  db.prepare("UPDATE beets_jobs SET status = 'running', started_at = ? WHERE id = ?").run(Date.now(), next.id);
  return getJob(next.id);
}

/** Resolves when a job is queued or the wait runs out, whichever comes first. */
export function waitForJob(ms: number, onClose: (stop: () => void) => void): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      waiters.delete(done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    waiters.add(done);
    onClose(done);
  });
}

export function finishJob(id: number, ok: boolean, output: string): boolean {
  const cut = output.length > MAX_OUTPUT ? output.slice(0, MAX_OUTPUT) + '\n… (cut here: the full output was longer)' : output;
  const { changes } = db
    .prepare("UPDATE beets_jobs SET status = ?, finished_at = ?, output = ? WHERE id = ? AND status = 'running'")
    .run(ok ? 'done' : 'failed', Date.now(), cut, id);
  return Number(changes) > 0;
}
