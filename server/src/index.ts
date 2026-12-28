import { APP_NAME } from './brand.js';
import cors from '@fastify/cors';
import Fastify from 'fastify';
import { ZodError } from 'zod';
import { existsSync, readdirSync } from 'node:fs';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, features } from './config.js';
import { UpstreamError } from './http.js';
import { verifyToken, type TwuanflixUser } from './jellyfin.js';
import { JellyfinAdminError } from './jellyfinAdmin.js';
import { musicRoutes } from './routes/music.js';
import { inviteRoutes } from './routes/invites.js';
import { librarianRoutes } from './routes/librarian.js';
import { watchRoutes } from './routes/watch.js';
import { listeningRoutes } from './routes/listening.js';
import { libraryRoutes } from './routes/library.js';
import { mixesRoutes } from './routes/mixes.js';
import { tasteRoutes } from './routes/taste.js';
import { tasteSettings } from './taste.js';
import { reportRoutes } from './routes/reports.js';
import { feedbackRoutes } from './routes/feedback.js';
import { problemRoutes } from './routes/problems.js';
import { searchRoutes } from './routes/search.js';
import { videoRoutes } from './routes/video.js';
import { downloadRoutes } from './routes/downloads.js';
import { adminRoutes } from './routes/admin.js';
import { castRoutes } from './routes/cast.js';
import { initRemux } from './remux.js';
import { initGenreCorrections } from './genreCorrections.js';

declare module 'fastify' {
  interface FastifyRequest {
    user?: TwuanflixUser;
  }
}

// /dl download links carry the viewer's Jellyfin token as ?ApiKey=: keep it out of the request logs.
const redactUrl = (url: string) => url.replace(/([?&](?:api_?key|token)=)[^&]*/gi, '$1[redacted]');
const app = Fastify({
  logger: {
    level: process.env.LOG_LEVEL ?? 'info',
    serializers: {
      req: (req) => ({ method: req.method, url: redactUrl(req.url), host: req.host, remoteAddress: req.ip }),
    },
  },
});
await app.register(cors, { origin: true });

app.get('/api/health', async () => ({ ok: true, features }));

// Public, no sign-in: lets the app recognise this server behind the one address a person types, and find
// Jellyfin. Only these two fields, never versions, settings or anything about users.
app.get('/api/info', async () => ({
  app: 'twuanflix' as const,
  ...(config.jellyfinPublicUrl ? { jellyfinUrl: config.jellyfinPublicUrl } : {}),
}));

// Every other /api route needs the user's Jellyfin token: "Authorization: Bearer <token>".
// Decided on the route that matched, not the raw URL: the router decodes the path, so a raw-URL
// check could be dodged with percent-encoding ("/%61pi/..." still reaches "/api/..." routes).
app.addHook('onRequest', async (req, reply) => {
  const route = req.routeOptions.url ?? '';
  if (!route.startsWith('/api/') || route === '/api/health' || route === '/api/info') return;
  const token = req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) return reply.code(401).send({ error: 'Missing Jellyfin token' });
  const user = await verifyToken(token);
  if (!user) return reply.code(401).send({ error: 'Jellyfin session expired, please sign in again' });
  req.user = user;
});

app.get('/api/me', async (req) => ({
  id: req.user!.id,
  name: req.user!.name,
  isAdmin: req.user!.isAdmin,
  // Whether they've seen Your music taste: if not, the first DJ tap opens it instead of playing.
  tasteSeen: tasteSettings(req.user!.id).seen,
  features,
  ...(config.jellyfinVideoUrl ? { videoUrl: config.jellyfinVideoUrl } : {}),
  // Signed-in users only (this route is behind the token check): where Cast devices reach Jellyfin.
  ...(config.jellyfinCastUrl ? { castUrl: config.jellyfinCastUrl } : {}),
  ...(config.castVideo ? { castVideo: config.castVideo } : {}),
  // Where apps signed in at older addresses move to (the app checks both answer before it switches).
  ...(config.jellyfinPublicUrl ? { jellyfinUrl: config.jellyfinPublicUrl } : {}),
  ...(config.twuanflixPublicUrl ? { twuanflixUrl: config.twuanflixPublicUrl } : {}),
}));

app.setErrorHandler((err: any, req, reply) => {
  if (err instanceof ZodError) return reply.code(400).send({ error: 'Invalid request', details: err.issues });
  if (err instanceof JellyfinAdminError) {
    if ((err.status ?? 502) >= 500) req.log.warn({ err }, 'jellyfin admin error');
    return reply.code(err.status ?? 502).send({ error: err.message });
  }
  if (err instanceof UpstreamError) {
    req.log.warn({ err }, 'upstream error');
    // Pass through "you're not allowed / quota reached" style errors; mask the rest as 502.
    const status = err.status >= 400 && err.status < 500 ? err.status : 502;
    return reply.code(status === 401 ? 502 : status).send({ error: err.message });
  }
  if (typeof err.statusCode === 'number' && err.statusCode < 500) {
    return reply.code(err.statusCode).send({ error: err.message });
  }
  req.log.error({ err }, 'unhandled error');
  return reply.code(500).send({ error: `Something went wrong on the ${APP_NAME} server` });
});

await app.register(searchRoutes);
await app.register(videoRoutes);
await app.register(musicRoutes);
await app.register(reportRoutes);
await app.register(feedbackRoutes);
await app.register(problemRoutes);
await app.register(mixesRoutes);
await app.register(tasteRoutes);
await app.register(inviteRoutes);
await app.register(librarianRoutes);
await app.register(watchRoutes);
await app.register(listeningRoutes);
await app.register(libraryRoutes);
await app.register(downloadRoutes);
await app.register(adminRoutes);
await app.register(castRoutes);
// Optional private parts, left out of the public release: each is loaded only when its folder is there.
// The path is computed, so tsc and the build don't need the folder (".ts" under tsx, ".js" once built).
// Each is a folder under src/private with an index exporting register(app).
const privateDir = new URL('./private/', import.meta.url);
if (existsSync(privateDir)) {
  const ext = extname(fileURLToPath(import.meta.url));
  for (const part of readdirSync(privateDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()) {
    const entry = new URL(`${part}/index${ext}`, privateDir);
    if (existsSync(entry)) await (await import(entry.href)).register(app);
  }
}

await initRemux(app.log);
// The owner's genre corrections (genre-corrections.json): read once here, so bad entries show at start.
const corrections = initGenreCorrections((msg) => app.log.warn(msg));
app.log.info({ artists: corrections.artists.size, albums: corrections.albums.size, aliases: corrections.aliases.size }, 'Genre corrections loaded');

await app.listen({ port: config.port, host: '0.0.0.0' });
app.log.info({ features }, `${APP_NAME} server ready`);
