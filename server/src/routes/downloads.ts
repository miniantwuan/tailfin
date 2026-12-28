// Full-quality video downloads the phone can't play as they are: the server repackages them (remux.ts)
// and serves the finished file.
//
// /api/downloads/remux*: signed in like every /api route (Authorization: Bearer <Jellyfin token>).
// /dl/:jobId/video.mp4: outside /api (the phone's background downloader can't set headers on every
// platform), signed in with ?ApiKey=<Jellyfin token> (or the same Authorization header), and only for
// the person who prepared it. Reached through the direct https address (REMUX_PUBLIC_URL), never
// Cloudflare: requests that came through a Cloudflare tunnel are refused.
import { APP_NAME } from '../brand.js';
import fs from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { features } from '../config.js';
import { verifyToken } from '../jellyfin.js';
import { jobFile, jobFor, prepare, release, view } from '../remux.js';
import { parseRange } from '../remuxPlan.js';

const Id = z.string().regex(/^[0-9a-f]{32}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const PrepareBody = z.object({ itemId: Id, mediaSourceId: Id });
const JobId = z.string().regex(/^[0-9a-f]{32}$/);

function tokenOf(req: FastifyRequest): string | undefined {
  const q = req.query as Record<string, string | undefined>;
  const auth = req.headers.authorization ?? '';
  return q.ApiKey || q.api_key || auth.match(/^Bearer\s+(.+)$/i)?.[1] || auth.match(/Token="([^"]+)"/)?.[1] || undefined;
}

export async function downloadRoutes(app: FastifyInstance) {
  const off = (reply: FastifyReply) => reply.code(503).send({ error: `Preparing downloads is not set up on the ${APP_NAME} server` });

  app.post('/api/downloads/remux', async (req, reply) => {
    if (!features.remux) return off(reply);
    const { itemId, mediaSourceId } = PrepareBody.parse(req.body);
    return prepare(req.user!, itemId, mediaSourceId);
  });

  app.get<{ Params: { jobId: string } }>('/api/downloads/remux/:jobId', async (req, reply) => {
    const job = JobId.safeParse(req.params.jobId).success ? jobFor(req.user!, req.params.jobId) : undefined;
    if (!job) return reply.code(404).send({ error: 'Download not found' });
    return view(job);
  });

  app.delete<{ Params: { jobId: string } }>('/api/downloads/remux/:jobId', async (req, reply) => {
    const job = JobId.safeParse(req.params.jobId).success ? jobFor(req.user!, req.params.jobId) : undefined;
    if (!job) return reply.code(404).send({ error: 'Download not found' });
    release(job);
    return reply.code(204).send();
  });

  app.route<{ Params: { jobId: string } }>({
    method: ['GET', 'HEAD'],
    url: '/dl/:jobId/video.mp4',
    handler: async (req, reply) => {
      if (req.headers['cf-ray'] || req.headers['cf-connecting-ip']) {
        return reply.code(403).send({ error: 'Download this from the direct video address, not through Cloudflare' });
      }
      const token = tokenOf(req);
      if (!token) return reply.code(401).send({ error: 'Missing Jellyfin token' });
      const user = await verifyToken(token);
      if (!user) return reply.code(401).send({ error: 'Jellyfin session expired, please sign in again' });
      const job = JobId.safeParse(req.params.jobId).success ? jobFor(user, req.params.jobId) : undefined;
      if (!job) return reply.code(404).send({ error: 'Download not found' });
      if (job.state !== 'ready') return reply.code(409).send({ error: 'This download is not ready yet' });

      const file = jobFile(job.id);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(file);
      } catch {
        return reply.code(404).send({ error: 'Download not found' });
      }
      const size = stat.size;
      // Stable validators so the phone's downloader can resume (iOS URLSession needs ETag or Last-Modified).
      const etag = `"${job.id}-${size}"`;
      const lastModified = stat.mtime.toUTCString();
      reply.headers({
        'content-type': 'video/mp4',
        'accept-ranges': 'bytes',
        etag,
        'last-modified': lastModified,
        'cache-control': 'private, no-store',
        'content-disposition': 'attachment; filename="video.mp4"',
      });
      const ifRange = req.headers['if-range'];
      const rangeOk = !ifRange || ifRange === etag || ifRange === lastModified;
      const range = rangeOk ? parseRange(req.headers.range, size) : null;
      if (range === 'invalid') return reply.code(416).header('content-range', `bytes */${size}`).send();
      const [start, end] = range ?? [0, size - 1];
      reply.code(range ? 206 : 200).header('content-length', String(size === 0 ? 0 : end - start + 1));
      if (range) reply.header('content-range', `bytes ${start}-${end}/${size}`);
      if (req.method === 'HEAD' || size === 0) return reply.send();
      return reply.send(fs.createReadStream(file, { start, end }));
    },
  });
}
