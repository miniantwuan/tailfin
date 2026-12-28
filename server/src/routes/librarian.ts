// The librarian (tools/beets/librarian.py, in the beets LXC) calls this after tagging new downloads.
// The server then asks Jellyfin to re-read those albums, so the new tags show up, and lists albums beets
// couldn't match on one GitHub issue (a comment per run), so they can be checked by hand.
//
// A plain library scan isn't enough: for songs Jellyfin already has, it keeps the old artist, album,
// genre and MusicBrainz values (see refreshAlbumTags in jellyfinAdmin.ts). Lidarr's import usually
// gets scanned before the librarian has tagged it, so most albums need the per-album refresh.
//
// Not under /api: the caller is a machine with a shared secret (LIBRARIAN_TOKEN), not a Jellyfin user.
import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config, features } from '../config.js';
import { db } from '../db.js';
import { UpstreamError } from '../http.js';
import { refreshAlbumTags } from '../jellyfinAdmin.js';
import { clearGenreFamilies } from '../genreFamilies.js';
import { github } from './reports.js';
import { saveSounds, soundCount } from '../sound.js';

const Body = z.object({
  tagged: z.array(z.object({ folder: z.string().max(500), album: z.string().max(500).optional() })).max(500).default([]),
  skipped: z.array(z.object({ folder: z.string().max(500), reason: z.string().max(300).optional() })).max(500).default([]),
});

const ISSUE_KEY = 'librarian_issue';
export const LAST_RUN_KEY = 'librarian_last_run';

/** "Artist/Album" from the librarian -> the folder as Jellyfin sees it. Refuses anything that climbs out. */
export function jellyfinFolder(relative: string): string | undefined {
  const parts = relative.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.length === 0 || parts.some((p) => p === '..' || p.includes('\0'))) return undefined;
  return [config.librarianJellyfinRoot.replace(/\/+$/, ''), ...parts].join('/');
}

export function authorized(header: string | undefined): boolean {
  const given = Buffer.from(header?.match(/^Bearer\s+(.+)$/i)?.[1] ?? '');
  const want = Buffer.from(config.librarianToken ?? '');
  return want.length > 0 && given.length === want.length && timingSafeEqual(given, want);
}

/** Folder names go inside code spans: no backticks or newlines, so they can't break the markdown. */
const code = (s: string) => '`' + s.replace(/[`\r\n]/g, "'").slice(0, 200) + '`';

async function reportSkipped(skipped: z.infer<typeof Body>['skipped']): Promise<number | undefined> {
  if (!features.errorReports || skipped.length === 0) return undefined;
  const list = skipped
    .slice(0, 100)
    .map((s) => `- ${code(s.folder)}${s.reason ? ` (${s.reason.replace(/[\r\n]/g, ' ').slice(0, 150)})` : ''}`)
    .join('\n');
  const more = skipped.length > 100 ? `\n- …and ${skipped.length - 100} more (see /data/report/librarian.log)` : '';
  const text =
    `${skipped.length} new album${skipped.length === 1 ? '' : 's'} couldn't be tagged automatically ` +
    `(no confident MusicBrainz match). They still play, with the tags they came with.\n\n${list}${more}`;

  const fresh = async () => {
    const issue = await github<{ number: number }>('/issues', {
      title: 'Librarian: new albums that need a look',
      body:
        `${text}\n\nTo fix one: inside the beets LXC run \`beet import /music/<Artist>/<Album>\` and pick the right release, ` +
        `or leave it as it is. _Later runs add to this issue as comments; close it once they're sorted._`,
      labels: ['librarian'],
    });
    db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(ISSUE_KEY, String(issue.number));
    return issue.number;
  };

  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(ISSUE_KEY) as { value: string } | undefined;
  if (!row) return fresh();
  try {
    await github(`/issues/${row.value}/comments`, { body: text });
    return Number(row.value);
  } catch (err) {
    // Deleted or moved: start a new one. (A closed issue still takes comments, which reopen nothing;
    // the owner sees them in notifications.)
    if (err instanceof UpstreamError && (err.status === 404 || err.status === 410)) return fresh();
    throw err;
  }
}

const num = z.number().finite();
const SoundBody = z.object({
  songs: z
    .array(
      z.object({
        path: z.string().min(1).max(1000),
        title: z.string().max(500).optional(),
        album: z.string().max(500).optional(),
        artist: z.string().max(500).optional(),
        albumArtist: z.string().max(500).optional(),
        duration: num.optional(),
        bpm: num,
        beatConfidence: num.optional(),
        danceability: num,
        loudness: num,
        dynamicComplexity: num,
        onsetRate: num,
        energy: num.optional(),
        brightness: num,
        noisiness: num,
        zcr: num,
        mfcc: z.array(num).length(12),
      }),
    )
    .max(1000),
});

export async function librarianRoutes(app: FastifyInstance) {
  // Song sound measurements from tools/beets/analyze.py (same shared secret as the librarian).
  app.post('/hooks/analysis', { bodyLimit: 20 * 1024 * 1024 }, async (req, reply) => {
    if (!features.soundAnalysis) return reply.code(404).send({ error: 'Sound analysis is not set up on this server' });
    if (!authorized(req.headers.authorization)) return reply.code(401).send({ error: 'Wrong librarian token' });
    const { songs } = SoundBody.parse(req.body);
    saveSounds(songs);
    return reply.code(202).send({ received: songs.length, total: soundCount() });
  });

  app.post('/hooks/librarian', async (req, reply) => {
    if (!features.librarian) return reply.code(404).send({ error: 'The librarian is not set up on this server' });
    if (!authorized(req.headers.authorization)) return reply.code(401).send({ error: 'Wrong librarian token' });
    const body = Body.parse(req.body);

    let scanned = false;
    let refreshed = 0;
    const folders = [...new Set(body.tagged.map((t) => jellyfinFolder(t.folder)).filter((f): f is string => Boolean(f)))];
    if (folders.length > 0) {
      try {
        const result = await refreshAlbumTags(folders);
        // New tags: Library › Genres is worked out again on next open.
        clearGenreFamilies();
        refreshed = result.refreshed.length;
        scanned = true;
      } catch (err) {
        req.log.warn({ err }, 'librarian: could not ask Jellyfin to re-read the albums');
      }
    }
    let issue: number | undefined;
    try {
      issue = await reportSkipped(body.skipped);
    } catch (err) {
      req.log.warn({ err }, 'librarian: could not file the GitHub issue');
    }
    req.log.info({ tagged: body.tagged.length, skipped: body.skipped.length, refreshed, scanned, issue }, 'librarian run');
    // For the admin page's overview: when the librarian last reported, and what.
    db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
      LAST_RUN_KEY,
      JSON.stringify({ at: new Date().toISOString(), tagged: body.tagged.length, skipped: body.skipped.length, refreshed, issue }),
    );
    return reply.code(202).send({ received: true, scanned, refreshed, issue });
  });
}
