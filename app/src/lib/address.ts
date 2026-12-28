// One address for everything: a reverse proxy serves Jellyfin at https://<host> and the Twuanflix server
// under https://<host>/twuanflix. This finds both from the one address a person types, and moves people
// already signed in at older addresses onto the ones the Twuanflix server offers (/api/me).
import { APP_NAME } from './brand';
import { useSession, type Session } from './session';
import { signInWorksAt } from './jellyfin';

/** Where this sign-in's Jellyfin and (optional) Twuanflix server are. */
export interface ServerAddresses {
  jellyfinUrl: string;
  twuanflixUrl?: string;
}

/**
 * Why an address couldn't be used. 'unreachable': nothing answered at all (wrong address, or offline).
 * 'noJellyfinUrl': a Twuanflix server answered at the address itself but doesn't say where Jellyfin is
 * (its JELLYFIN_PUBLIC_URL setting is empty).
 */
export class AddressError extends Error {
  constructor(public kind: 'unreachable' | 'noJellyfinUrl') {
    super(kind === 'unreachable' ? 'Nothing answered at that address' : `The ${APP_NAME} server doesn't say where Jellyfin is`);
  }
}

/** The server's path behind a shared address (Caddy: handle_path /tailfin/*). */
export const SERVER_PREFIX = '/tailfin';
/** The same path under the project's first name. Servers set up before the rename answer only here. */
export const TWUANFLIX_PREFIX = '/twuanflix';
// Short, so a wrong address fails fast rather than hanging (React Native's fetch has no limit of its own).
const PROBE_MS = 5000;

const trimSlash = (url: string) => url.replace(/\/+$/, '');
const httpUrl = (v: unknown) => (typeof v === 'string' && /^https?:\/\/[^\s/]+/i.test(v) ? trimSlash(v) : undefined);
const httpsUrl = (v: unknown) => (typeof v === 'string' && /^https:\/\/[^\s/]+/i.test(v) ? trimSlash(v) : undefined);

/** The same address, ignoring case of scheme/host, trailing slashes and a missing scheme. */
export function sameAddress(a: string, b: string): boolean {
  const norm = (u: string) => trimSlash(u.trim()).replace(/^https?:\/\//i, '').toLowerCase();
  return norm(a) === norm(b);
}

/**
 * GET a JSON answer with a short time limit. `answered` is false only when nothing came back at all
 * (no connection, time out); an HTTP error still counts as an answer.
 */
async function probe(url: string): Promise<{ answered: boolean; json?: any }> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), PROBE_MS);
  try {
    const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: abort.signal });
    if (!res.ok) return { answered: true };
    try {
      return { answered: true, json: await res.json() };
    } catch {
      return { answered: true };
    }
  } catch {
    return { answered: false };
  } finally {
    clearTimeout(timer);
  }
}

const isTwuanflix = (info: any) => info?.app === 'twuanflix';
const isJellyfin = (info: any) => typeof info?.Id === 'string' && info.Id.length > 0;
// PublicSystemInfo.Id is the server's SystemId (data/device.txt, written as a 32-hex Guid "N"); compare it
// without dashes or case in case an older install stored it differently.
const sameServerId = (a: string, b: string) => a.replace(/-/g, '').toLowerCase() === b.replace(/-/g, '').toLowerCase();

/**
 * The addresses to try for what someone typed. With a scheme: just that. Without one, an IP address,
 * localhost or an address with a port is usually a home server on http (as before); a name like
 * myserver.example.com is usually https, so that's tried first, then http.
 */
function candidates(typed: string): string[] {
  const t = trimSlash(typed.trim());
  if (/^https?:\/\//i.test(t)) return [t];
  const host = t.split('/')[0];
  const local = /:\d+$/.test(host) || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || /^localhost$/i.test(host) || host.startsWith('[');
  return local ? [`http://${t}`] : [`https://${t}`, `http://${t}`];
}

/**
 * Finds the Jellyfin and Twuanflix addresses behind what someone typed (A):
 * 1. A/tailfin/api/info (or, on servers set up before the rename, A/twuanflix/api/info) answers as
 *    Twuanflix: Twuanflix at that path, Jellyfin at its jellyfinUrl, else A.
 * 2. A/api/info answers as Twuanflix: Twuanflix at A, Jellyfin at its jellyfinUrl (AddressError
 *    'noJellyfinUrl' when the server doesn't say).
 * 3. Otherwise Jellyfin alone at A (requests and other server features off).
 * Throws AddressError 'unreachable' when nothing answered at all. Signing in to Jellyfin is up to the caller.
 */
export async function discoverServers(typed: string): Promise<ServerAddresses> {
  const list = candidates(typed);
  let anyAnswer = false;
  for (const base of list) {
    const [named, older, root, jellyfin] = await Promise.all([
      probe(`${base}${SERVER_PREFIX}/api/info`),
      probe(`${base}${TWUANFLIX_PREFIX}/api/info`),
      probe(`${base}/api/info`),
      probe(`${base}/System/Info/Public`),
    ]);
    const prefix = isTwuanflix(named.json) ? SERVER_PREFIX : TWUANFLIX_PREFIX;
    const prefixed = prefix === SERVER_PREFIX ? named : older;
    if (isTwuanflix(prefixed.json)) return { twuanflixUrl: base + prefix, jellyfinUrl: httpUrl(prefixed.json.jellyfinUrl) ?? base };
    if (isTwuanflix(root.json)) {
      const jellyfinUrl = httpUrl(root.json.jellyfinUrl);
      if (!jellyfinUrl) throw new AddressError('noJellyfinUrl');
      return { twuanflixUrl: base, jellyfinUrl };
    }
    if (isJellyfin(jellyfin.json)) return { jellyfinUrl: base };
    anyAnswer ||= named.answered || older.answered || root.answered || jellyfin.answered;
  }
  if (!anyAnswer) throw new AddressError('unreachable');
  // Something answered but didn't look like Jellyfin (an older Jellyfin, a base path, a proxy page):
  // let the sign-in itself decide.
  return { jellyfinUrl: list[0] };
}

// Offers already checked this run (addresses only, never the sign-in), so a failed check isn't repeated
// every time /api/me is fetched. The next app start tries again.
const tried = new Set<string>();
let moving: Promise<void> | undefined;

/**
 * Moves the signed-in session to the addresses the Twuanflix server offers (/api/me jellyfinUrl,
 * twuanflixUrl) when they differ, so people signed in at older addresses never need to sign in again.
 * Only https addresses, and only once each new one answers: Jellyfin's /System/Info/Public (the same
 * server as before, when the old address still answers), then this sign-in at the new Jellyfin address
 * (GET /Users/Me as the same user), and Twuanflix's /api/info. If any check fails, nothing changes. The
 * token stays as it is (same Jellyfin); it goes only to the new Jellyfin address, and only after the
 * public checks passed. It is never logged.
 */
export function adoptServerAddresses(offer: { jellyfinUrl?: string; twuanflixUrl?: string }): Promise<void> {
  moving ??= move(offer)
    .catch(() => undefined)
    .finally(() => {
      moving = undefined;
    });
  return moving;
}

async function move(offer: { jellyfinUrl?: string; twuanflixUrl?: string }) {
  const before = useSession.getState().session;
  if (!before) return;
  const patch: Partial<Session> = {};
  const jellyfinUrl = httpsUrl(offer.jellyfinUrl);
  const twuanflixUrl = httpsUrl(offer.twuanflixUrl);
  if (jellyfinUrl && jellyfinUrl !== before.jellyfinUrl) patch.jellyfinUrl = jellyfinUrl;
  if (twuanflixUrl && before.twuanflixUrl && twuanflixUrl !== before.twuanflixUrl) patch.twuanflixUrl = twuanflixUrl;
  if (!patch.jellyfinUrl && !patch.twuanflixUrl) return;

  const key = `${patch.jellyfinUrl ?? ''} ${patch.twuanflixUrl ?? ''}`;
  if (tried.has(key)) return;
  tried.add(key);

  const [newJellyfin, oldJellyfin, newTwuanflix] = await Promise.all([
    patch.jellyfinUrl ? probe(`${patch.jellyfinUrl}/System/Info/Public`) : undefined,
    patch.jellyfinUrl ? probe(`${before.jellyfinUrl}/System/Info/Public`) : undefined,
    patch.twuanflixUrl ? probe(`${patch.twuanflixUrl}/api/info`) : undefined,
  ]);
  if (patch.jellyfinUrl) {
    if (!isJellyfin(newJellyfin?.json)) return;
    // A different Jellyfin wouldn't know this sign-in: only move when it's the same server.
    if (isJellyfin(oldJellyfin?.json) && !sameServerId(oldJellyfin!.json.Id, newJellyfin!.json.Id)) return;
  }
  if (patch.twuanflixUrl && !isTwuanflix(newTwuanflix?.json)) return;
  // The sign-in itself must work there (a proxy can answer /System/Info/Public yet block or rewrite the rest).
  if (patch.jellyfinUrl && !(await signInWorksAt(patch.jellyfinUrl, { token: before.token, userId: before.userId }, PROBE_MS))) return;

  // Signed out, or in as someone else, while checking: leave the new session alone.
  const now = useSession.getState().session;
  if (!now || now.token !== before.token || now.userId !== before.userId) return;
  await useSession.getState().update(patch);
}
