// The signed-in user's library, organised on the server so the rules can change without an app build.
import type { FastifyInstance } from 'fastify';
import { genreFamiliesFor } from '../genreFamilies.js';
import { videoCategoriesFor } from '../videoCategories.js';

export async function libraryRoutes(app: FastifyInstance) {
  // Library › Genres: genre families with their albums and artists (genres.ts rules).
  app.get('/api/music/genre-families', async (req) => ({ families: await genreFamiliesFor(req.user!) }));
  // Watch › categories: which categories each movie and show belongs to (categories.ts rules).
  app.get('/api/video/categories', async (req) => videoCategoriesFor(req.user!));
}
