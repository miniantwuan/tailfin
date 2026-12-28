// Resume listening: each person's last listening spot, kept here so any of their devices can pick it
// up (docs/cards/f1-resume-listening.md). The person is always the one the token belongs to.
//
// Two kinds of save, so a long queue isn't sent again every few seconds:
// - PUT /api/listening           the whole spot: queue, song, moment (a new queueId each time)
// - PUT /api/listening/position  only the song and moment, for the queue already saved (409 if the
//                                saved queue is a different one: the app then sends the whole spot)
// The newest save wins. savedAt is this server's clock and always goes up, so devices never compare
// their own clocks.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db } from '../db.js';

export const MAX_QUEUE = 10_000;

const Id = z
  .string()
  .regex(/^[0-9a-f-]{32,36}$/i)
  .transform((s) => s.replace(/-/g, '').toLowerCase());
const Token = z.string().regex(/^[0-9a-zA-Z_-]{8,64}$/);
const Device = { deviceId: Token, deviceName: z.string().trim().min(1).max(80) };
const Entry = z.object({
  id: Id,
  /** Added with "Add to queue". */
  queued: z.literal(true).optional(),
  /** Why the DJ picked it. */
  why: z.string().max(200).optional(),
});
const FullBody = z
  .object({
    ...Device,
    queueId: Token,
    queue: z.array(Entry).min(1).max(MAX_QUEUE),
    /** The order before shuffle, as places in `queue`. */
    order: z.array(z.number().int().min(0)).max(MAX_QUEUE).optional(),
    index: z.number().int().min(0),
    position: z.number().min(0).max(86_400),
    source: z.string().max(300).nullable(),
    shuffle: z.boolean(),
    repeat: z.enum(['none', 'all', 'single']),
    /** The DJ carries on from this artist. */
    djAfter: Id.optional(),
  })
  .refine((b) => b.index < b.queue.length, { message: 'index is past the end of the queue', path: ['index'] })
  .refine((b) => !b.order || b.order.every((i) => i < b.queue.length), { message: 'order names a place past the end of the queue', path: ['order'] });
const PositionBody = z.object({ ...Device, queueId: Token, index: z.number().int().min(0), position: z.number().min(0).max(86_400) });

interface Row {
  queue_id: string;
  device_id: string;
  device_name: string;
  queue_json: string;
  idx: number;
  position: number;
  saved_at: number;
}

const rowOf = (userId: string) => db.prepare('SELECT * FROM listening_state WHERE user_id = ?').get(userId) as unknown as Row | undefined;
/** Later than the last save even if the clock stepped back. */
const stamp = (prev?: Row) => Math.max(Date.now(), (prev?.saved_at ?? 0) + 1);

export async function listeningRoutes(app: FastifyInstance) {
  // The saved spot, or null. `?brief=1` leaves the queue out (a cheap "is there anything newer?").
  app.get<{ Querystring: { brief?: string } }>('/api/listening', async (req) => {
    const row = rowOf(req.user!.id);
    if (!row) return { state: null };
    const saved = JSON.parse(row.queue_json) as { queue: unknown[]; order?: number[]; source: string | null; shuffle: boolean; repeat: string; djAfter?: string };
    const { queue, order, ...rest } = saved;
    return {
      state: {
        queueId: row.queue_id,
        deviceId: row.device_id,
        deviceName: row.device_name,
        savedAt: row.saved_at,
        index: row.idx,
        position: row.position,
        ...rest,
        length: queue.length,
        ...(req.query.brief ? {} : { queue, ...(order ? { order } : {}) }),
      },
    };
  });

  app.put('/api/listening', { bodyLimit: 2 * 1024 * 1024 }, async (req) => {
    const { deviceId, deviceName, queueId, index, position, ...saved } = FullBody.parse(req.body);
    const savedAt = stamp(rowOf(req.user!.id));
    db.prepare(
      `INSERT INTO listening_state (user_id, queue_id, device_id, device_name, queue_json, idx, position, saved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET queue_id = excluded.queue_id, device_id = excluded.device_id,
         device_name = excluded.device_name, queue_json = excluded.queue_json, idx = excluded.idx,
         position = excluded.position, saved_at = excluded.saved_at`,
    ).run(req.user!.id, queueId, deviceId, deviceName, JSON.stringify(saved), index, position, savedAt);
    return { savedAt };
  });

  app.put('/api/listening/position', async (req, reply) => {
    const b = PositionBody.parse(req.body);
    const row = rowOf(req.user!.id);
    if (!row || row.queue_id !== b.queueId) return reply.code(409).send({ error: 'The saved queue is a different one' });
    const length = (JSON.parse(row.queue_json) as { queue: unknown[] }).queue.length;
    if (b.index >= length) return reply.code(400).send({ error: 'index is past the end of the queue' });
    const savedAt = stamp(row);
    db.prepare('UPDATE listening_state SET device_id = ?, device_name = ?, idx = ?, position = ?, saved_at = ? WHERE user_id = ?').run(
      b.deviceId,
      b.deviceName,
      b.index,
      b.position,
      savedAt,
      req.user!.id,
    );
    return { savedAt };
  });

  // Forget the saved spot (all of this person's devices then start with nothing queued).
  app.delete('/api/listening', async (req) => {
    db.prepare('DELETE FROM listening_state WHERE user_id = ?').run(req.user!.id);
    return { ok: true };
  });
}
