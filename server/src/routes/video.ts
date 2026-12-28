import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { features } from '../config.js';
import { myVideoRequests, requestVideo, videoDetails } from '../seerr.js';

const createBody = z.object({
  mediaType: z.enum(['movie', 'tv']),
  tmdbId: z.number().int().positive(),
  seasons: z.union([z.literal('all'), z.array(z.number().int().positive())]).optional(),
});

export async function videoRoutes(app: FastifyInstance) {
  app.addHook('onRequest', async (_req, reply) => {
    if (!features.videoRequests) return reply.code(503).send({ error: 'Video requests are not set up (Jellyseerr)' });
  });

  app.get<{ Params: { mediaType: string; tmdbId: string } }>('/api/video/:mediaType/:tmdbId', async (req, reply) => {
    const mediaType = z.enum(['movie', 'tv']).safeParse(req.params.mediaType);
    if (!mediaType.success) return reply.code(400).send({ error: 'mediaType must be movie or tv' });
    return videoDetails(mediaType.data, Number(req.params.tmdbId));
  });

  app.post('/api/requests/video', async (req, reply) => {
    const body = createBody.parse(req.body);
    return reply.code(201).send({ request: await requestVideo(req.user!, body) });
  });

  app.get('/api/requests/video', async (req) => ({ requests: await myVideoRequests(req.user!) }));
}
