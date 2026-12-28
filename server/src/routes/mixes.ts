import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { artistKey } from '../lastfm.js';
import { smoothOrder, soundOf } from '../sound.js';
import { buildDj } from '../dj.js';
import { mixesFor } from '../mixes.js';
import { similarForRadio } from '../radio.js';

const OrderBody = z.object({
  tracks: z
    .array(
      z.object({
        id: z.string().max(64),
        title: z.string().max(500).optional(),
        album: z.string().max(500).optional(),
        albumArtist: z.string().max(500).optional(),
        artist: z.string().max(1000).optional(),
      }),
    )
    .max(2000),
  heard: z.array(z.string().max(64)).max(2000).optional(),
  first: z.string().max(64).optional(),
});

export async function mixesRoutes(app: FastifyInstance) {
  // Today's daily mixes and Discover for the signed-in user. ?refresh=1 rebuilds them.
  app.get<{ Querystring: { refresh?: string } }>('/api/mixes', async (req) => mixesFor(req.user!, req.query.refresh === '1'));

  // The DJ: a fresh set every call. ?after=<artist id> carries on from where the last set ended.
  app.get<{ Querystring: { after?: string } }>('/api/dj', async (req, reply) => {
    const after = req.query.after ? String(req.query.after) : undefined;
    if (after && !/^[0-9a-f-]{32,36}$/i.test(after)) return reply.code(400).send({ error: 'Invalid artist id' });
    return buildDj(req.user!, { after: after?.replace(/-/g, '').toLowerCase() });
  });

  // A shuffle where each song sounds like the one before (for the app's Shuffle buttons). Songs in
  // `heard` (played on this phone in the last hours) go last. `order` is null when too few of these
  // songs have been analysed; the app then uses its own shuffle.
  app.post('/api/sound/order', async (req) => {
    const body = OrderBody.parse(req.body);
    const heard = new Set(body.heard ?? []);
    const items = body.tracks.map((t) => ({ ...t, artist: artistKey((t.artist ?? '').split(', ')[0]), sound: soundOf({ ...t, artist: (t.artist ?? '').split(', ')[0] }) }));
    const fresh = items.filter((t) => !heard.has(t.id));
    const later = items.filter((t) => heard.has(t.id));
    // Start with a given song (e.g. one of your own in "Your top songs"), unless it was heard recently.
    const first = body.first ? fresh.find((t) => t.id === body.first) : undefined;
    const a = fresh.length >= 3 ? smoothOrder(fresh, { first }) : fresh;
    if (!a) return { order: null, analysed: items.filter((t) => t.sound).length };
    const b = later.length >= 3 ? (smoothOrder(later) ?? later) : later;
    return { order: [...a, ...b].map((t) => t.id), analysed: items.filter((t) => t.sound).length };
  });

  // Songs similar to a seed song, album or artist, for radio. Empty when Last.fm isn't set up.
  app.get<{ Querystring: { seed?: string } }>('/api/radio/similar', async (req, reply) => {
    const seed = String(req.query.seed ?? '');
    if (!/^[0-9a-f-]{32,36}$/i.test(seed)) return reply.code(400).send({ error: 'Invalid seed id' });
    return similarForRadio(req.user!, seed);
  });
}
