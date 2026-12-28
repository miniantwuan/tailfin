// Sign-in for the admin pages the server shows (routes/admin.ts): a Jellyfin admin's username and
// password, checked with Jellyfin and never stored; then a cookie.
//
// Cookie: random id (only its hash is stored), HttpOnly, SameSite=Strict, Secure on https, 4 hours.
// It has no Path attribute on purpose: the browser then scopes it to the directory of the sign-in URL,
// i.e. <mount>/admin, whatever prefix the proxy adds (the server can't see that prefix).
// CSRF: SameSite=Strict, plus every POST must come from this page's own origin (Origin / Sec-Fetch-Site).
//
// The music finder (src/private) has its own older copy of this. It can move onto this one later.
import { APP_NAME } from './brand.js';
import { createHash, randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from './config.js';
import { db } from './db.js';
import { requestJson, UpstreamError } from './http.js';
import { serverVersion } from './version.js';

export type SignInResult = { ok: true; userId: string; name: string } | { ok: false; reason: 'wrong' | 'refused' | 'not-admin' };

interface AuthenticationResult {
  User?: { Id: string; Name: string; Policy?: { IsAdministrator?: boolean } };
  AccessToken?: string;
}

// Jellyfin needs a client description on sign-in. One fixed device id: Jellyfin replaces this user's
// earlier admin-page session on each sign-in instead of collecting devices, and we log out right after.
const CLIENT = `MediaBrowser Client="${APP_NAME} admin", Device="${APP_NAME} server", DeviceId="twuanflix-admin", Version="${serverVersion ?? '0.0.0'}"`;

/** Signs in to Jellyfin with a username and password; never logs or stores the password. */
export async function signInJellyfinAdmin(
  username: string,
  password: string,
  onLogoutFailed: (err: unknown) => void = () => undefined,
): Promise<SignInResult> {
  let auth: AuthenticationResult;
  try {
    auth = await requestJson<AuthenticationResult>('Jellyfin', `${config.jellyfinUrl}/Users/AuthenticateByName`, {
      method: 'POST',
      headers: { Authorization: CLIENT },
      body: { Username: username, Pw: password },
    });
  } catch (err) {
    // 401: wrong name or password. 403: Jellyfin refused a right password (disabled account, no remote
    // access, session/device limits, parental schedule). 400 can come back for an empty name.
    if (err instanceof UpstreamError && err.status === 403) return { ok: false, reason: 'refused' };
    if (err instanceof UpstreamError && [400, 401].includes(err.status)) return { ok: false, reason: 'wrong' };
    throw err;
  }
  const user = auth?.User;
  if (auth?.AccessToken) {
    // We only needed to know who this is. End the Jellyfin session so no token is left behind.
    await requestJson('Jellyfin', `${config.jellyfinUrl}/Sessions/Logout`, {
      method: 'POST',
      headers: { Authorization: `${CLIENT}, Token="${auth.AccessToken}"` },
    }).catch(onLogoutFailed);
  }
  if (!user?.Id) return { ok: false, reason: 'wrong' };
  if (!user.Policy?.IsAdministrator) return { ok: false, reason: 'not-admin' };
  return { ok: true, userId: user.Id.replace(/-/g, '').toLowerCase(), name: user.Name };
}

// ---------- Sessions ----------

db.exec(`
  -- Admin page sign-ins. The cookie holds a random id; only its SHA-256 is stored here.
  CREATE TABLE IF NOT EXISTS admin_sessions (
    id_hash     TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL,     -- Jellyfin id, lowercase, no dashes
    user_name   TEXT NOT NULL,
    created_at  INTEGER NOT NULL,  -- ms since 1970
    expires_at  INTEGER NOT NULL
  );
`);

// Short, so someone who loses admin rights in Jellyfin loses these pages soon after.
export const SESSION_HOURS = 4;
const COOKIE = 'tf_admin';
const hashId = (id: string) => createHash('sha256').update(id).digest('hex');

export function createSession(userId: string, name: string): string {
  const now = Date.now();
  db.prepare('DELETE FROM admin_sessions WHERE expires_at <= ?').run(now);
  const id = randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO admin_sessions (id_hash, user_id, user_name, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').run(
    hashId(id),
    userId,
    name,
    now,
    now + SESSION_HOURS * 3_600_000,
  );
  return id;
}

export function getSession(id: string | undefined): { userId: string; name: string } | undefined {
  if (!id || id.length > 100) return undefined;
  const row = db.prepare('SELECT user_id, user_name, expires_at FROM admin_sessions WHERE id_hash = ?').get(hashId(id)) as
    | { user_id: string; user_name: string; expires_at: number }
    | undefined;
  if (!row || row.expires_at <= Date.now()) return undefined;
  return { userId: row.user_id, name: row.user_name };
}

export function deleteSession(id: string | undefined) {
  if (id) db.prepare('DELETE FROM admin_sessions WHERE id_hash = ?').run(hashId(id));
}

// ---------- Cookie and request helpers ----------

export function readCookie(req: FastifyRequest): string | undefined {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === COOKIE) return v.join('=');
  }
  return undefined;
}

/** https as the browser sees it: directly, or behind a reverse proxy (X-Forwarded-Proto). */
const isHttps = (req: FastifyRequest) =>
  req.protocol === 'https' || String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase() === 'https';

export function setCookie(reply: FastifyReply, req: FastifyRequest, value: string, maxAge: number) {
  const parts = [`${COOKIE}=${value}`, `Max-Age=${maxAge}`, 'HttpOnly', 'SameSite=Strict'];
  if (isHttps(req)) parts.push('Secure');
  reply.header('Set-Cookie', parts.join('; '));
}

const hostOf = (u: string | undefined) => {
  if (!u) return undefined;
  try {
    return new URL(u).host.toLowerCase();
  } catch {
    return undefined;
  }
};

/** POSTs only from this page: the browser's Origin must be one of the addresses this server answers on. */
export function sameOrigin(req: FastifyRequest): boolean {
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin') return false;
  const origin = hostOf(String(req.headers.origin ?? ''));
  if (!origin) return false;
  const ours = new Set(
    [
      String(req.headers.host ?? ''),
      String(req.headers['x-forwarded-host'] ?? '').split(',')[0].trim(),
      hostOf(process.env.PUBLIC_URL),
      hostOf(config.twuanflixPublicUrl),
    ]
      .filter(Boolean)
      .map((h) => h!.toLowerCase()),
  );
  return ours.has(origin);
}

export const signedIn = (req: FastifyRequest) => getSession(readCookie(req));

export function noStore(reply: FastifyReply) {
  reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer').header('X-Content-Type-Options', 'nosniff');
}

// ---------- Sign-in rate limits ----------

const windowed = (store: Map<string, number[]>, key: string, windowMs: number) => {
  const now = Date.now();
  if (store.size > 5000) for (const [k, v] of store) if (!v.some((t) => now - t < windowMs)) store.delete(k);
  const recent = (store.get(key) ?? []).filter((t) => now - t < windowMs);
  store.set(key, recent);
  return recent;
};

// The direct peer only (no trustProxy; forwarded-for headers are ignored, since anyone reaching the proxy
// could set them). Behind a proxy every visitor shares one count, which is fine for an admin-only page.
const attempts = new Map<string, number[]>();
export function allowAttempt(ip: string, max: number) {
  const recent = windowed(attempts, ip, 3_600_000);
  if (recent.length >= max) return false;
  recent.push(Date.now());
  return true;
}

// Jellyfin disables an account after LoginAttemptsBeforeLockout wrong passwords (default 3), and it sees
// all of these as coming from this server. So a name gets at most 2 wrong tries per 15 minutes here.
const wrongByName = new Map<string, number[]>();
export const wrongTries = (name: string) => windowed(wrongByName, name, 15 * 60_000);
