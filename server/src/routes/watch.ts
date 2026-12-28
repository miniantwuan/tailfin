// Small per-user Watch settings Jellyfin can't keep itself.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db } from '../db.js';

const Id = z
  .string()
  .regex(/^[0-9a-f-]{32,36}$/i)
  .transform((s) => s.replace(/-/g, '').toLowerCase());
const HideBody = z.object({ seriesId: Id, episodeId: Id });

export async function watchRoutes(app: FastifyInstance) {
  // Shows the user removed from Next up, with the episode that was showing when they did.
  app.get('/api/next-up/hidden', async (req) => {
    const rows = db
      .prepare('SELECT series_id AS seriesId, episode_id AS episodeId, hidden_at AS hiddenAt FROM next_up_hidden WHERE user_id = ?')
      .all(req.user!.id);
    return { hidden: rows };
  });

  // "Remove from Next up": hide this show while Next up still points at this episode.
  app.post('/api/next-up/hidden', async (req) => {
    const { seriesId, episodeId } = HideBody.parse(req.body);
    db.prepare(
      `INSERT INTO next_up_hidden (user_id, series_id, episode_id) VALUES (?, ?, ?)
       ON CONFLICT (user_id, series_id) DO UPDATE SET episode_id = excluded.episode_id, hidden_at = datetime('now')`,
    ).run(req.user!.id, seriesId, episodeId);
    return { ok: true };
  });

  // Undo (the app's rollback if something else fails, or a future "Show again").
  app.delete<{ Params: { seriesId: string } }>('/api/next-up/hidden/:seriesId', async (req, reply) => {
    const parsed = Id.safeParse(req.params.seriesId);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid show id' });
    db.prepare('DELETE FROM next_up_hidden WHERE user_id = ? AND series_id = ?').run(req.user!.id, parsed.data);
    return { ok: true };
  });
}
