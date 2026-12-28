// "Report a problem" for one song, episode or movie (DESIGN.md §2 "Report a problem"). A person says
// what is wrong with it and may suggest downloading it again. Reports are kept in this server's own
// database and read by an admin on the admin pages (Reports tab): they are about the library, not the
// app, so they never go to GitHub and work with no extra settings.
//
// Nothing here talks to Lidarr, Sonarr, Radarr or Seerr. "Ask for a new copy" is only a mark
// on the report for the admin to act on; this server never starts a download or a search because of one.
//
// The sender is the signed-in Jellyfin user (from the verified token, never from the body).
// With REPORT_NOTIFY_URL set, a new report also sends a short notice there (notify.ts).
//   POST /api/problems            { item, problem, note?, redownload?, position?, device? } → 201 { sent, id }
//                                 The same person reporting the same item again while their first report
//                                 is still open updates that report (200) instead of adding another.
// For the admin pages (cookie session, see admin.ts):
//   problemList()                 open reports, then the last closed ones
//   decideProblem(id, status, by) 'done' | 'dismissed' | 'open'
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db } from '../db.js';
import { normalizeId } from '../jellyfin.js';
import { adminReportsUrl, sendNotice, type Notice } from '../notify.js';

/** What can be wrong, by kind of item. The words people see live in the app and on the admin page. */
export const PROBLEMS = {
  song: ['wont-play', 'bad-sound', 'wrong-song', 'wrong-details', 'other'],
  episode: ['wont-play', 'bad-picture-sound', 'subtitles', 'wrong-video', 'wrong-details', 'other'],
  movie: ['wont-play', 'bad-picture-sound', 'subtitles', 'wrong-video', 'wrong-details', 'other'],
} as const;
type ItemType = keyof typeof PROBLEMS;

/** How each problem reads on the admin page: the words the person tapped in the app (problemReport.ts). */
const PROBLEM_LABELS: Record<string, string> = {
  'wont-play': "Won't play",
  'bad-sound': 'Sounds bad or cuts off',
  'bad-picture-sound': 'Picture or sound is bad',
  subtitles: 'Subtitles are wrong or missing',
  'wrong-song': "It's the wrong song",
  'wrong-details': 'Wrong title or artwork',
  other: 'Something else',
};
export const problemLabel = (problem: string, type: ItemType) =>
  problem === 'wrong-video' ? (type === 'movie' ? "It's the wrong movie" : "It's the wrong episode") : (PROBLEM_LABELS[problem] ?? problem);

const MIN_OTHER_NOTE = 5;
const PER_USER = 10;
const PER_USER_WINDOW_MS = 10 * 60_000;
const CLOSED_SHOWN = 30;

const short = (max: number) => z.string().trim().max(max).optional();
const jellyfinId = z
  .string()
  .trim()
  .regex(/^[0-9a-fA-F-]{8,40}$/)
  .transform(normalizeId);

const ProblemBody = z
  .object({
    item: z.object({
      type: z.enum(['song', 'episode', 'movie']),
      /** The Jellyfin id of the song, episode or movie. */
      id: jellyfinId,
      title: z.string().trim().min(1).max(300),
      /** Song: its artist. Episode: its show. */
      by: short(300),
      /** Song: its album. Episode: "S2 · E3". Movie: the year. */
      detail: short(300),
      /** Song: the album's Jellyfin id. Episode: the show's. */
      parentId: jellyfinId.optional(),
    }),
    problem: z.string().max(40),
    note: z.string().trim().max(1000).optional().default(''),
    /** "Ask for a new copy": a mark for the admin. Never starts a download. */
    redownload: z.boolean().optional().default(false),
    /** How far in it was, in seconds, when it was playing as they reported it. */
    position: z.number().finite().min(0).max(1_000_000).optional(),
    device: z
      .object({ model: short(100), os: short(20), osVersion: short(40), appVersion: short(40), build: short(40) })
      .optional(),
  })
  .superRefine((b, ctx) => {
    if (!(PROBLEMS[b.item.type] as readonly string[]).includes(b.problem)) {
      ctx.addIssue({ code: 'custom', path: ['problem'], message: `Not a problem a ${b.item.type} can have` });
    }
    if (b.problem === 'other' && b.note.length < MIN_OTHER_NOTE) {
      ctx.addIssue({ code: 'custom', path: ['note'], message: 'Say what is wrong' });
    }
  });

export interface ProblemRow {
  id: number;
  user_id: string;
  user_name: string;
  item_type: ItemType;
  item_id: string;
  title: string;
  by_line: string | null;
  detail: string | null;
  parent_id: string | null;
  problem: string;
  note: string;
  redownload: number;
  position: number | null;
  device: string | null;
  status: 'open' | 'done' | 'dismissed';
  decided_by: string | null;
  decided_at: string | null;
  created_at: string;
  updated_at: string;
}

// SQLite's datetime('now') is UTC without a zone mark; the admin page shows times in the reader's own zone.
const iso = (t: string | null) => (t ? `${t.replace(' ', 'T')}Z` : undefined);

export const problemToApi = (r: ProblemRow) => ({
  id: r.id,
  from: r.user_name,
  item: { type: r.item_type, id: r.item_id, title: r.title, by: r.by_line ?? undefined, detail: r.detail ?? undefined, parentId: r.parent_id ?? undefined },
  problem: r.problem,
  problemLabel: problemLabel(r.problem, r.item_type),
  note: r.note,
  redownload: r.redownload === 1,
  position: r.position ?? undefined,
  device: r.device ? (JSON.parse(r.device) as Record<string, string>) : undefined,
  status: r.status,
  decidedBy: r.decided_by ?? undefined,
  decidedAt: iso(r.decided_at),
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

const KINDS: Record<ItemType, string> = { song: 'Song', episode: 'Episode', movie: 'Movie' };

/** The notice for a new report: what, the problem, their words, who. No ids, no device details. */
export function problemNotice(r: ReturnType<typeof problemToApi>): Notice {
  const what = [r.item.title, r.item.by, r.item.detail].filter(Boolean).join(' · ');
  const lines = [
    `${KINDS[r.item.type]}: ${what}`,
    `${r.problemLabel}${r.redownload ? ' · Asks for a new copy' : ''}`,
    r.note ? `“${r.note}”` : null,
    `From ${r.from}`,
  ];
  return { title: 'Problem report', message: lines.filter((l) => l !== null).join('\n'), url: adminReportsUrl(), data: r };
}

/** What "Send a test notice" on the admin pages sends. */
export const testNotice = (by: string): Notice => ({
  title: 'Problem report (test)',
  message: `This is a test from the admin pages, sent by ${by}. Real notices look like this:\nSong: Title · Artist · Album\nWon't play\nFrom Name`,
  url: adminReportsUrl(),
});

export const openProblemCount = () => (db.prepare("SELECT COUNT(*) AS n FROM problem_reports WHERE status = 'open'").get() as { n: number }).n;

/** Open reports (oldest first, so nothing waits unseen), then the most recently closed. */
export function problemList() {
  const open = db.prepare("SELECT * FROM problem_reports WHERE status = 'open' ORDER BY id").all() as unknown as ProblemRow[];
  const closed = db
    .prepare("SELECT * FROM problem_reports WHERE status != 'open' ORDER BY decided_at DESC, id DESC LIMIT ?")
    .all(CLOSED_SHOWN) as unknown as ProblemRow[];
  return { open: open.map(problemToApi), closed: closed.map(problemToApi) };
}

/** Marks a report fixed or dismissed, or opens it again. Undefined when there is no such report. */
export function decideProblem(id: number, status: ProblemRow['status'], by: string) {
  const res =
    status === 'open'
      ? db.prepare("UPDATE problem_reports SET status = 'open', decided_by = NULL, decided_at = NULL, updated_at = datetime('now') WHERE id = ?").run(id)
      : db
          .prepare("UPDATE problem_reports SET status = ?, decided_by = ?, decided_at = datetime('now'), updated_at = datetime('now') WHERE id = ?")
          .run(status, by, id);
  if (!res.changes) return undefined;
  return problemToApi(db.prepare('SELECT * FROM problem_reports WHERE id = ?').get(id) as unknown as ProblemRow);
}

// ---------- Limit (in memory; resets on restart, which is fine) ----------

const userHits = new Map<string, number[]>();
function take(userId: string): boolean {
  const now = Date.now();
  const hits = (userHits.get(userId) ?? []).filter((t) => now - t < PER_USER_WINDOW_MS);
  if (hits.length >= PER_USER) return false;
  hits.push(now);
  userHits.set(userId, hits);
  return true;
}

export async function problemRoutes(app: FastifyInstance) {
  app.post('/api/problems', async (req, reply) => {
    const b = ProblemBody.parse(req.body);
    const user = req.user!;
    if (!take(user.id)) return reply.code(429).send({ error: 'Too many reports in a short time. Try again in a little while.' });

    const device = b.device && Object.values(b.device).some(Boolean) ? JSON.stringify(b.device) : null;
    const position = b.position === undefined ? null : Math.round(b.position);
    const existing = db
      .prepare("SELECT id FROM problem_reports WHERE user_id = ? AND item_id = ? AND status = 'open'")
      .get(user.id, b.item.id) as { id: number } | undefined;

    if (existing) {
      db.prepare(
        `UPDATE problem_reports SET title = ?, by_line = ?, detail = ?, parent_id = ?, problem = ?, note = ?, redownload = ?,
           position = ?, device = ?, updated_at = datetime('now') WHERE id = ?`,
      ).run(b.item.title, b.item.by ?? null, b.item.detail ?? null, b.item.parentId ?? null, b.problem, b.note, b.redownload ? 1 : 0, position, device, existing.id);
      req.log.info({ report: existing.id, type: b.item.type, problem: b.problem, redownload: b.redownload }, 'problem report updated');
      return { sent: true, id: existing.id, updated: true };
    }

    const res = db
      .prepare(
        `INSERT INTO problem_reports (user_id, user_name, item_type, item_id, title, by_line, detail, parent_id, problem, note, redownload, position, device)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(user.id, user.name, b.item.type, b.item.id, b.item.title, b.item.by ?? null, b.item.detail ?? null, b.item.parentId ?? null, b.problem, b.note, b.redownload ? 1 : 0, position, device);
    const id = Number(res.lastInsertRowid);
    req.log.info({ report: id, type: b.item.type, problem: b.problem, redownload: b.redownload }, 'problem report received');
    // Only for a new report (an edited one already told the admin), and never waited for.
    void sendNotice(problemNotice(problemToApi(db.prepare('SELECT * FROM problem_reports WHERE id = ?').get(id) as unknown as ProblemRow)), req.log);
    return reply.code(201).send({ sent: true, id });
  });
}
