import type { FastifyInstance } from 'fastify';
import { features } from '../config.js';
import { searchLibrary } from '../jellyfin.js';
import { searchMusic } from '../lidarr.js';
import { searchVideo } from '../seerr.js';

/**
 * One search box for everything: what's already in Jellyfin, plus
 * movies/TV (Jellyseerr) and music (Lidarr) that could be requested.
 * Each source fails on its own, so one service being down doesn't break search.
 */
export async function searchRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { q?: string } }>('/api/search', async (req, reply) => {
    const q = req.query.q?.trim();
    if (!q || q.length < 2) return reply.code(400).send({ error: 'Search needs at least 2 characters' });

    const errors: Record<string, string> = {};
    const settle = async <T>(name: string, enabled: boolean, fn: () => Promise<T[]>): Promise<T[]> => {
      if (!enabled) return [];
      try {
        return await fn();
      } catch (err) {
        req.log.warn({ err }, `${name} search failed`);
        errors[name] = (err as Error).message;
        return [];
      }
    };

    const [library, video, music] = await Promise.all([
      settle('library', true, () => searchLibrary(req.user!, q)),
      settle('video', features.videoRequests, () => searchVideo(q)),
      settle('music', features.musicRequests, () => searchMusic(q)),
    ]);

    return { library, video, music, errors };
  });
}
