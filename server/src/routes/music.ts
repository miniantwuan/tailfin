import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config, features } from '../config.js';
import { db, toApi, type MusicRequestRow } from '../db.js';
import { addAlbum, addArtist, artistDiscography, fetchMusicQueue, musicProgress, MusicUnavailableError } from '../lidarr.js';
import { musicLimitStatus } from '../invites.js';

const createBody = z.object({
  kind: z.enum(['artist', 'album']),
  foreignId: z.string().uuid(),
  title: z.string().min(1).max(300),
  artistName: z.string().max(300).default(''),
  imageUrl: z.string().url().max(1000).optional(),
});

const getRow = (id: number) =>
  db.prepare('SELECT * FROM music_requests WHERE id = ?').get(id) as MusicRequestRow | undefined;

function setStatus(id: number, status: string, extra: { error?: string | null; decidedBy?: string } = {}) {
  db.prepare(
    `UPDATE music_requests
       SET status = ?, error = ?, decided_by = COALESCE(?, decided_by), updated_at = datetime('now')
     WHERE id = ?`,
  ).run(status, extra.error ?? null, extra.decidedBy ?? null, id);
}

/** Sends an approved request to Lidarr and records the outcome. */
async function sendToLidarr(row: MusicRequestRow, decidedBy: string) {
  try {
    if (row.kind === 'artist') await addArtist(row.foreign_id);
    else await addAlbum(row.foreign_id);
    setStatus(row.id, 'searching', { decidedBy });
  } catch (err) {
    setStatus(row.id, 'failed', { error: (err as Error).message, decidedBy });
  }
}

/** Approved with nothing grabbed for this long: "Not found yet" instead of "Requested". */
export const NOT_FOUND_AFTER_MS = 3 * 24 * 60 * 60 * 1000;

const ACTIVE = new Set(['searching', 'notFound', 'downloading', 'stuck', 'partial']);

/** SQLite datetime('now') is UTC "YYYY-MM-DD HH:MM:SS". */
const sqliteTime = (t: string) => Date.parse(t.replace(' ', 'T') + 'Z');

/**
 * Updates in-progress requests with where Lidarr is at. Lidarr calls per refresh: one queue fetch
 * (only when something is active) plus one lookup per active row.
 * updated_at changes only when the status does, so for a `searching` row it's when it started
 * searching (approval, or a download that fell out of the queue).
 */
async function refreshProgress(rows: MusicRequestRow[]) {
  const active = rows.filter((r) => ACTIVE.has(r.status));
  if (!active.length) return;
  // Queue unreachable: fall back to file counts only.
  const queue = await fetchMusicQueue().catch(() => null);
  await Promise.all(
    active.map(async (r) => {
      try {
        let next: string = await musicProgress(r.kind, r.foreign_id, queue);
        if (next === 'searching') {
          if (!queue && r.status !== 'partial') {
            // Without the queue we can't tell whether anything is downloading; keep what we knew.
            next = r.status;
          } else if (r.status === 'notFound') {
            next = 'notFound'; // still nothing; don't reset its clock
          } else if (r.status === 'searching' && Date.now() - sqliteTime(r.updated_at) > NOT_FOUND_AFTER_MS) {
            next = 'notFound';
          }
        }
        if (next !== r.status) {
          setStatus(r.id, next);
          r.status = next;
        }
      } catch {
        // Lidarr unreachable: keep last known status.
      }
    }),
  );
}

export async function musicRoutes(app: FastifyInstance) {
  app.addHook('onRequest', async (_req, reply) => {
    if (!features.musicRequests) return reply.code(503).send({ error: 'Music requests are not set up (Lidarr)' });
  });

  // An artist and their albums, for the "request one album" screen. Read-only.
  app.get<{ Params: { foreignArtistId: string } }>('/api/music/artist/:foreignArtistId', async (req, reply) => {
    const id = z.string().uuid().safeParse(req.params.foreignArtistId);
    if (!id.success) return reply.code(400).send({ error: 'Invalid artist id' });
    try {
      const result = await artistDiscography(id.data.toLowerCase());
      if (!result) return reply.code(404).send({ error: 'Artist not found' });
      return result;
    } catch (err) {
      if (!(err instanceof MusicUnavailableError)) throw err;
      req.log.warn({ err }, 'music artist lookup failed');
      return reply.code(503).send({ error: 'Music search is unavailable right now. Try again in a few minutes.' });
    }
  });

  app.post('/api/requests/music', async (req, reply) => {
    const body = createBody.parse(req.body);
    const user = req.user!;

    const duplicate = db
      .prepare(
        `SELECT * FROM music_requests WHERE foreign_id = ? AND status NOT IN ('declined', 'failed') LIMIT 1`,
      )
      .get(body.foreignId) as MusicRequestRow | undefined;
    if (duplicate) return reply.code(200).send({ request: toApi(duplicate), duplicate: true });

    // Weekly album limit (set per invite). An album counts 1; "Request every album" counts each
    // studio album and EP the artist has.
    let albumCount = 1;
    const limited = !user.isAdmin && musicLimitStatus(user.id).limit !== undefined;
    if (body.kind === 'artist' && limited) {
      const discography = await artistDiscography(body.foreignId).catch(() => undefined);
      if (!discography) return reply.code(503).send({ error: "Couldn't count this artist's albums right now. Try again in a minute." });
      const counted = discography.albums.filter((a) => ['Album', 'EP'].includes(a.albumType ?? '') && !a.secondaryTypes?.length).length;
      albumCount = Math.max(1, counted);
    }
    // Checked again here, with no await between this and the insert below, so two requests sent at
    // the same moment can't both slip under the limit.
    const again = db
      .prepare(`SELECT * FROM music_requests WHERE foreign_id = ? AND status NOT IN ('declined', 'failed') LIMIT 1`)
      .get(body.foreignId) as MusicRequestRow | undefined;
    if (again) return reply.code(200).send({ request: toApi(again), duplicate: true });
    const limit = user.isAdmin ? undefined : musicLimitStatus(user.id);
    if (limit?.limit !== undefined && albumCount > (limit.remaining ?? 0)) {
      const left = limit.remaining ?? 0;
      const message =
        left === 0
          ? `You've used all ${limit.limit} album requests for this week. Try again in a few days.`
          : body.kind === 'artist'
            ? `This artist has ${albumCount} albums, but you have ${left} album request${left === 1 ? '' : 's'} left this week. Try requesting albums one at a time.`
            : `You have no album requests left this week.`;
      return reply.code(429).send({ error: message, limit });
    }

    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO music_requests (kind, foreign_id, title, artist_name, image_url, user_id, user_name, album_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(body.kind, body.foreignId, body.title, body.artistName, body.imageUrl ?? null, user.id, user.name, albumCount);
    const row = getRow(Number(lastInsertRowid))!;

    if (user.isAdmin || config.musicAutoApprove) {
      await sendToLidarr(row, user.name);
    }
    return reply.code(201).send({ request: toApi(getRow(row.id)!) });
  });

  // Your own requests. Admins can pass ?scope=all to see everyone's.
  app.get<{ Querystring: { scope?: string } }>('/api/requests/music', async (req) => {
    const user = req.user!;
    const all = req.query.scope === 'all' && user.isAdmin;
    const rows = (
      all
        ? db.prepare('SELECT * FROM music_requests ORDER BY created_at DESC LIMIT 200').all()
        : db
            .prepare('SELECT * FROM music_requests WHERE user_id = ? ORDER BY created_at DESC LIMIT 100')
            .all(user.id)
    ) as unknown as MusicRequestRow[];
    await refreshProgress(rows);
    return { requests: rows.map(toApi) };
  });

  app.post<{ Params: { id: string } }>('/api/requests/music/:id/approve', async (req, reply) => {
    if (!req.user!.isAdmin) return reply.code(403).send({ error: 'Admins only' });
    const row = getRow(Number(req.params.id));
    if (!row) return reply.code(404).send({ error: 'Request not found' });
    if (row.status !== 'pending' && row.status !== 'failed') {
      return reply.code(409).send({ error: `Request is already ${row.status}` });
    }
    await sendToLidarr(row, req.user!.name);
    return { request: toApi(getRow(row.id)!) };
  });

  app.post<{ Params: { id: string } }>('/api/requests/music/:id/decline', async (req, reply) => {
    if (!req.user!.isAdmin) return reply.code(403).send({ error: 'Admins only' });
    const row = getRow(Number(req.params.id));
    if (!row) return reply.code(404).send({ error: 'Request not found' });
    setStatus(row.id, 'declined', { decidedBy: req.user!.name });
    return { request: toApi(getRow(row.id)!) };
  });

  // Users can cancel their own pending requests.
  app.delete<{ Params: { id: string } }>('/api/requests/music/:id', async (req, reply) => {
    const row = getRow(Number(req.params.id));
    if (!row) return reply.code(404).send({ error: 'Request not found' });
    if (row.user_id !== req.user!.id && !req.user!.isAdmin) return reply.code(403).send({ error: 'Not yours' });
    if (row.status !== 'pending') return reply.code(409).send({ error: 'Only pending requests can be cancelled' });
    db.prepare('DELETE FROM music_requests WHERE id = ?').run(row.id);
    return reply.code(204).send();
  });
}
