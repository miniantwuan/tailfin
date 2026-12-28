// "Send feedback" from the app (Settings › Send feedback, DESIGN.md §2): a bug or an idea, filed as a
// GitHub issue and added as a card to the shared Kanban board (BOARD.md, Obsidian Kanban format).
//
// The sender is the signed-in Jellyfin user (from the verified token, never from the body). Text is
// scrubbed with the same scrubber as error reports (no tokens, server addresses, emails or long ids).
// A screenshot, if any, is committed to its own branch (GitHub's REST API has no way to attach a file
// to an issue) and shown in the issue by its github.com address. The board card is best-effort: if it
// can't be written, the issue is still filed and the app still hears "sent".
import { APP_NAME } from '../brand.js';
import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { z } from 'zod';
import { features } from '../config.js';
import { UpstreamError } from '../http.js';
import { githubApi, scrub } from './reports.js';
import { serverVersionLabel } from '../version.js';

export const ATTACHMENTS_BRANCH = 'feedback-attachments';
export const BOARD_PATH = 'BOARD.md';
/** The intake column: "New" on the seven-column board (docs/WORKFLOW.md), "Ideas" on the older five-column one. */
const BOARD_COLUMNS = ['## New', '## Ideas'];

const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;
// Base64 makes the image a third bigger; the rest of the body is a few KB.
const BODY_LIMIT = Math.ceil((MAX_SCREENSHOT_BYTES * 4) / 3) + 256 * 1024;

const PER_USER = 5;
const PER_USER_WINDOW_MS = 10 * 60_000;
// Across everyone, so a burst can't use up the token's GitHub allowance.
const ALL_USERS_PER_HOUR = 40;

const short = (max: number) => z.string().trim().max(max).optional();

const FeedbackBody = z.object({
  kind: z.enum(['bug', 'idea']),
  text: z.string().trim().min(10).max(4000),
  /** What was playing, when the person left "Include what's playing" on. */
  playing: z
    .object({
      type: z.enum(['song', 'video']),
      title: z.string().trim().max(200),
      artist: short(200),
      album: short(200),
      /** What the music queue was started from ("Playlist: Road trip"). */
      source: short(200),
      /** Episode line ("S2 · E3 · Hello"), for a video. */
      episode: short(200),
      /** Where it plays when not on the phone ("Living Room TV"). */
      on: short(100),
    })
    .optional(),
  /** The app screen the person was on before opening Settings. */
  screen: short(200),
  device: z.object({
    model: short(100),
    os: short(20),
    osVersion: short(40),
    appVersion: short(40),
    build: short(40),
  }),
  screenshot: z
    .object({
      /** Base64 image data (no data: prefix). The app resizes to at most 1600 px on the long side first. */
      data: z.string().min(1),
      type: z.enum(['image/jpeg', 'image/png']).optional(),
    })
    .optional(),
});
type Feedback = z.infer<typeof FeedbackBody>;

// ---------- Limits (in memory; reset on restart, which is fine) ----------

const userHits = new Map<string, number[]>();
let allHits: number[] = [];

function take(userId: string): boolean {
  const now = Date.now();
  const hits = (userHits.get(userId) ?? []).filter((t) => now - t < PER_USER_WINDOW_MS);
  allHits = allHits.filter((t) => now - t < 3_600_000);
  if (hits.length >= PER_USER || allHits.length >= ALL_USERS_PER_HOUR) return false;
  hits.push(now);
  allHits.push(now);
  userHits.set(userId, hits);
  return true;
}

/** Nothing was filed (GitHub said no): don't count it against the person. */
function giveBack(userId: string) {
  userHits.get(userId)?.pop();
  allHits.pop();
}

// ---------- Text ----------

/** Scrubbed, and "@name" can't ping anyone on GitHub. */
function clean(text: string): string {
  return scrub(text).replace(/@(?=[A-Za-z0-9])/g, '@​');
}

/** One line, at most `max` characters, with an ellipsis when cut. */
function oneLine(text: string, max: number): string {
  const line = text.split('\n').find((l) => l.trim())?.trim().replace(/\s+/g, ' ') ?? '';
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

export function issueTitle(kind: Feedback['kind'], text: string): string {
  return `[${kind}] ${oneLine(clean(text), 80)}`;
}

/**
 * The card's title: plain words only. No "#" (would become tags), "[[ ]]" (links), "%%" (comments) or
 * leading list marks, so a card can never break the board's format.
 */
export function cardTitle(text: string): string {
  return oneLine(scrub(text), 70)
    .replace(/[#[\]%`|]/g, '')
    .replace(/^[-*+>\s]+/, '')
    .replace(/\s+/g, ' ')
    .trim() || 'Feedback';
}

function platformLabel(os?: string): string {
  const v = (os ?? '').toLowerCase();
  return /^[a-z]{2,20}$/.test(v) ? v : 'unknown';
}

function playingLine(p: NonNullable<Feedback['playing']>): string {
  if (p.type === 'song') {
    const parts = [`“${p.title}”`, p.artist ? `by ${p.artist}` : null, p.album ? `· ${p.album}` : null, p.source ? `(from ${p.source})` : null];
    return clean(parts.filter(Boolean).join(' '));
  }
  const parts = [p.title, p.episode ? `· ${p.episode}` : null, p.on ? `(playing on ${p.on})` : null];
  return clean(parts.filter(Boolean).join(' '));
}

function issueBody(f: Feedback, sender: string, screenshotUrl: string | null, screenshotFailed: boolean): string {
  const d = f.device;
  const device = [d.model, [d.os, d.osVersion].filter(Boolean).join(' ')].filter(Boolean).join(' · ') || 'unknown';
  const app = `${d.appVersion ?? '?'}${d.build ? ` (build ${d.build})` : ''}`;
  const lines: (string | null)[] = [
    clean(f.text),
    '',
    '---',
    `**Type:** ${f.kind === 'bug' ? 'Something’s wrong (bug)' : 'An idea'}`,
    `**From:** ${clean(sender)}`,
    `**Device:** ${clean(device)}`,
    `**App:** ${clean(app)}`,
    `**Server:** ${serverVersionLabel}`,
    f.playing ? `**Playing:** ${playingLine(f.playing)}` : null,
    f.screen ? `**Screen:** \`${clean(f.screen).replace(/`/g, '')}\`` : null,
    screenshotUrl ? '' : null,
    screenshotUrl ? `**Screenshot:**\n\n![Screenshot](${screenshotUrl})` : null,
    screenshotFailed ? '**Screenshot:** sent, but it couldn’t be saved on GitHub.' : null,
    '',
    `_Sent from Settings › Send feedback in the ${APP_NAME} app._`,
  ];
  return lines.filter((l) => l !== null).join('\n');
}

// ---------- Screenshot ----------

/** JPEG or PNG by its first bytes, whatever the app said. */
function imageKind(buf: Buffer): 'jpg' | 'png' | null {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  return null;
}

const contentsPath = (path: string) => `/contents/${path.split('/').map(encodeURIComponent).join('/')}`;

/** Creates the attachments branch from the default branch the first time. */
async function ensureAttachmentsBranch() {
  try {
    await githubApi('GET', `/branches/${ATTACHMENTS_BRANCH}`);
    return;
  } catch (err) {
    if (!(err instanceof UpstreamError && err.status === 404)) throw err;
  }
  const repo = await githubApi<{ default_branch: string }>('GET', '');
  const head = await githubApi<{ object: { sha: string } }>('GET', `/git/ref/heads/${encodeURIComponent(repo.default_branch)}`);
  try {
    await githubApi('POST', '/git/refs', { ref: `refs/heads/${ATTACHMENTS_BRANCH}`, sha: head.object.sha });
  } catch (err) {
    // Made by another report at the same moment: fine.
    if (!(err instanceof UpstreamError && err.status === 422)) throw err;
  }
}

/** Commits the image to the attachments branch; returns an address that shows it in the issue. */
async function saveScreenshot(buf: Buffer, ext: 'jpg' | 'png', kind: Feedback['kind']): Promise<string> {
  await ensureAttachmentsBranch();
  const month = new Date().toISOString().slice(0, 7);
  const path = `feedback/${month}/${randomUUID()}.${ext}`;
  const res = await githubApi<{ content: { html_url: string } }>('PUT', contentsPath(path), {
    message: `Feedback screenshot (${kind})`,
    content: buf.toString('base64'),
    branch: ATTACHMENTS_BRANCH,
  });
  // github.com/<repo>/blob/<branch>/<path>?raw=true: shows the image to anyone who can see the repo,
  // private repos included (raw.githubusercontent.com links would need a token).
  return `${res.content.html_url}?raw=true`;
}

// ---------- Board ----------

/**
 * Adds one card line at the end of the intake column ("## New", else "## Ideas"). Every other line stays exactly as it was
 * (Kanban settings block included). Null when the column isn't there.
 */
export function addCard(board: string, card: string): string | null {
  const lines = board.split('\n');
  const column = BOARD_COLUMNS.find((c) => lines.some((l) => l.trim() === c));
  const head = column ? lines.findIndex((l) => l.trim() === column) : -1;
  if (head < 0) return null;
  let end = lines.length;
  for (let i = head + 1; i < lines.length; i++) {
    if (/^#{1,6}\s/.test(lines[i]) || lines[i].startsWith('%%') || lines[i].trim() === '***') {
      end = i;
      break;
    }
  }
  // After the column's last card (or its continuation lines), else right under the heading.
  let at = head + 1;
  for (let i = head + 1; i < end; i++) if (lines[i].trim()) at = i + 1;
  lines.splice(at, 0, card);
  return lines.join('\n');
}

let boardQueue: Promise<unknown> = Promise.resolve();

async function addToBoard(card: string, log: FastifyBaseLogger): Promise<boolean> {
  const attempt = async () => {
    const file = await githubApi<{ content: string; sha: string; encoding: string }>('GET', contentsPath(BOARD_PATH));
    const text = Buffer.from(file.content, 'base64').toString('utf8');
    const next = addCard(text, card);
    if (next === null) {
      log.warn(`feedback: ${BOARD_PATH} has no "${BOARD_COLUMNS.join('" or "')}" column; card not added`);
      return false;
    }
    await githubApi('PUT', contentsPath(BOARD_PATH), {
      message: `Board: add feedback card`,
      content: Buffer.from(next, 'utf8').toString('base64'),
      sha: file.sha,
    });
    return true;
  };
  const run = boardQueue.then(async () => {
    try {
      return await attempt();
    } catch (err) {
      // Someone changed the board between our read and write: read it again and retry once.
      if (err instanceof UpstreamError && (err.status === 409 || err.status === 422)) return attempt();
      throw err;
    }
  });
  boardQueue = run.catch(() => undefined);
  try {
    return await run;
  } catch (err) {
    log.warn({ err }, 'feedback: could not add the board card (the issue is filed)');
    return false;
  }
}

// ---------- Route ----------

export async function feedbackRoutes(app: FastifyInstance) {
  app.post('/api/feedback', { bodyLimit: BODY_LIMIT }, async (req, reply) => {
    if (!features.feedback) return reply.code(404).send({ error: 'Feedback is turned off on this server' });
    const f = FeedbackBody.parse(req.body);
    const user = req.user!;

    let image: { buf: Buffer; ext: 'jpg' | 'png' } | null = null;
    if (f.screenshot) {
      const buf = Buffer.from(f.screenshot.data, 'base64');
      if (buf.length > MAX_SCREENSHOT_BYTES) return reply.code(413).send({ error: 'The screenshot is too big' });
      const ext = imageKind(buf);
      if (!ext) return reply.code(400).send({ error: 'The screenshot must be a JPEG or PNG image' });
      image = { buf, ext };
    }

    if (!take(user.id)) return reply.code(429).send({ error: 'Too many reports in a short time. Try again in a little while.' });

    // Screenshot first, so the issue can show it. If it fails, the issue is still filed without it.
    let screenshotUrl: string | null = null;
    if (image) {
      try {
        screenshotUrl = await saveScreenshot(image.buf, image.ext, f.kind);
      } catch (err) {
        req.log.warn({ err }, 'feedback: could not save the screenshot');
      }
    }

    let issue: { number: number; html_url: string };
    try {
      issue = await githubApi<{ number: number; html_url: string }>('POST', '/issues', {
        title: issueTitle(f.kind, f.text),
        body: issueBody(f, user.name, screenshotUrl, Boolean(image && !screenshotUrl)),
        labels: ['feedback', f.kind, platformLabel(f.device.os)],
      });
    } catch (err) {
      giveBack(user.id);
      req.log.warn({ err }, 'feedback: could not file the issue');
      return reply.code(502).send({ error: "Couldn't send the feedback. Try again in a moment." });
    }

    const card = `- [ ] [${f.kind}] ${cardTitle(f.text)} #feedback #${f.kind === 'idea' ? 'feature' : 'bug'} ([#${issue.number}](${issue.html_url}))`;
    const onBoard = await addToBoard(card, req.log);
    req.log.info({ issue: issue.number, kind: f.kind, onBoard, screenshot: Boolean(screenshotUrl) }, 'feedback filed');
    return reply.code(201).send({ sent: true, issue: issue.number, board: onBoard });
  });
}
