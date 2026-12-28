// Invites: single-use sign-up links that create a Jellyfin account with chosen library access,
// an optional expiry date and request limits. Expired accounts are disabled, never deleted.
import { randomBytes } from 'node:crypto';
import { db } from './db.js';
import { createUser, setUserDisabled, JellyfinAdminError } from './jellyfinAdmin.js';
import { normalizeId } from './jellyfin.js';
import { importJellyfinUser, setUserQuotas } from './seerr.js';
import { features } from './config.js';

export const LINK_DAYS = 7;

export interface InviteSettings {
  note?: string;
  libraryIds: string[];
  accountDays?: number;
  musicWeeklyLimit?: number;
  movieLimit?: number;
  movieDays?: number;
  tvLimit?: number;
  tvDays?: number;
}

export interface InviteRow {
  code: string;
  note: string | null;
  created_by: string;
  created_at: string;
  link_expires_at: string;
  library_ids: string;
  account_days: number | null;
  music_weekly_limit: number | null;
  movie_limit: number | null;
  movie_days: number | null;
  tv_limit: number | null;
  tv_days: number | null;
  used_at: string | null;
  used_by_user_id: string | null;
  used_by_name: string | null;
  revoked_at: string | null;
  problem: string | null;
}

export interface AccountRow {
  user_id: string;
  name: string;
  invite_code: string | null;
  created_at: string;
  expires_at: string | null;
  disabled_at: string | null;
  music_weekly_limit: number | null;
  seerr_user_id: number | null;
  seerr_warning: string | null;
}

const iso = (d: Date) => d.toISOString();
const daysFromNow = (days: number) => iso(new Date(Date.now() + days * 86_400_000));

export type InviteStatus = 'unused' | 'used' | 'expired' | 'revoked';
export function inviteStatus(r: InviteRow): InviteStatus {
  if (r.revoked_at) return 'revoked';
  if (r.used_at) return 'used';
  if (Date.parse(r.link_expires_at) < Date.now()) return 'expired';
  return 'unused';
}

export function inviteToApi(r: InviteRow) {
  return {
    code: r.code,
    note: r.note ?? undefined,
    createdAt: r.created_at,
    linkExpiresAt: r.link_expires_at,
    libraryIds: JSON.parse(r.library_ids) as string[],
    accountDays: r.account_days ?? undefined,
    musicWeeklyLimit: r.music_weekly_limit ?? undefined,
    movieLimit: r.movie_limit ?? undefined,
    movieDays: r.movie_days ?? undefined,
    tvLimit: r.tv_limit ?? undefined,
    tvDays: r.tv_days ?? undefined,
    status: inviteStatus(r),
    usedByName: r.used_by_name ?? undefined,
    usedAt: r.used_at ?? undefined,
    problem: r.problem ?? undefined,
  };
}

export function accountToApi(r: AccountRow) {
  return {
    userId: r.user_id,
    name: r.name,
    createdAt: r.created_at,
    expiresAt: r.expires_at ?? undefined,
    disabled: Boolean(r.disabled_at),
    musicWeeklyLimit: r.music_weekly_limit ?? undefined,
    // Only meaningful when Jellyseerr is set up: false means not linked yet (retried automatically).
    seerrLinked: features.videoRequests ? Boolean(r.seerr_user_id) : undefined,
    seerrWarning: r.seerr_warning ?? undefined,
  };
}

export function createInvite(createdBy: string, s: InviteSettings): InviteRow {
  // 128 random bits, URL-safe: unguessable, and short enough to text.
  const code = randomBytes(16).toString('base64url');
  db.prepare(
    `INSERT INTO invites (code, note, created_by, link_expires_at, library_ids, account_days, music_weekly_limit,
                          movie_limit, movie_days, tv_limit, tv_days)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    code,
    s.note ?? null,
    createdBy,
    daysFromNow(LINK_DAYS),
    JSON.stringify(s.libraryIds),
    s.accountDays ?? null,
    s.musicWeeklyLimit ?? null,
    s.movieLimit ?? null,
    s.movieDays ?? null,
    s.tvLimit ?? null,
    s.tvDays ?? null,
  );
  return getInvite(code)!;
}

export const getInvite = (code: string) =>
  db.prepare('SELECT * FROM invites WHERE code = ?').get(code) as InviteRow | undefined;

export class InviteError extends Error {
  constructor(
    message: string,
    public status = 400,
    /** Server-side detail for the log; never shown on the public page. */
    public detail?: string,
  ) {
    super(message);
  }
}

const SOMETHING_WRONG = 'Something went wrong creating your account. Try again later, or ask whoever invited you.';

const USERNAME = /^[A-Za-z0-9][A-Za-z0-9._-]{1,30}[A-Za-z0-9]$/;

/**
 * Uses an invite: claims it first (so two people can't use one link at once), creates the Jellyfin
 * account, applies limits, and gives the link back if account creation fails.
 */
export async function acceptInvite(code: string, username: string, password: string) {
  const invite = getInvite(code);
  if (!invite || inviteStatus(invite) !== 'unused') {
    throw new InviteError('This invite link has already been used or has expired. Ask for a new one.', 410);
  }
  const name = username.trim();
  if (!USERNAME.test(name)) {
    throw new InviteError('Usernames are 3 to 32 letters or numbers (dots, dashes and underscores are fine in the middle).');
  }
  if (password.length < 8) throw new InviteError('Pick a password with at least 8 characters.');
  if (password.length > 128) throw new InviteError('That password is too long.');

  // Claim the link atomically.
  const claimed = db
    .prepare("UPDATE invites SET used_at = datetime('now'), used_by_name = ? WHERE code = ? AND used_at IS NULL AND revoked_at IS NULL")
    .run(name, code);
  if (claimed.changes !== 1) throw new InviteError('This invite link has already been used. Ask for a new one.', 410);
  const release = () => db.prepare('UPDATE invites SET used_at = NULL, used_by_name = NULL WHERE code = ?').run(code);

  let userId: string;
  try {
    // createUser checks the name is free itself (409 when taken).
    const created = await createUser(name, password, JSON.parse(invite.library_ids));
    userId = normalizeId(created.id);
  } catch (err) {
    const orphan = err instanceof JellyfinAdminError ? (err as JellyfinAdminError & { orphanedUserName?: string }).orphanedUserName : undefined;
    if (orphan) {
      // A Jellyfin account was left half-set-up (it may see every library). Keep the link used and
      // tell admins on the Invites screen, rather than letting the next try create another one.
      db.prepare('UPDATE invites SET problem = ? WHERE code = ?').run(
        `Sign-up failed half-way. Delete the Jellyfin account "${orphan}" in the Jellyfin dashboard, then send a new invite.`,
        code,
      );
      throw new InviteError(SOMETHING_WRONG, 502, (err as Error).message);
    }
    release();
    if (err instanceof JellyfinAdminError) {
      if (err.status === 409) throw new InviteError('That username is taken. Try another one.', 409);
      if (err.status === 400) throw new InviteError(err.message, 400);
      throw new InviteError(SOMETHING_WRONG, 502, err.message);
    }
    throw err;
  }

  db.prepare('UPDATE invites SET used_by_user_id = ? WHERE code = ?').run(userId, code);
  db.prepare(
    `INSERT INTO accounts (user_id, name, invite_code, expires_at, music_weekly_limit) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET expires_at = excluded.expires_at, music_weekly_limit = excluded.music_weekly_limit`,
  ).run(userId, name, code, invite.account_days ? daysFromNow(invite.account_days) : null, invite.music_weekly_limit);

  // Seerr: the account works without it (music only), so a failure here doesn't undo the sign-up;
  // it's stored, shown to admins, and retried later by ensureSeerrAccount.
  const seerrWarning = await ensureSeerrAccount(getAccount(userId)!);
  return { userId, name, seerrWarning };
}

/**
 * Links an invited account to Jellyseerr (import + the invite's movie/TV quotas) if that hasn't
 * happened yet. Returns a warning message on failure (also stored), undefined on success or no-op.
 */
export async function ensureSeerrAccount(account: AccountRow): Promise<string | undefined> {
  if (!features.videoRequests || account.seerr_user_id) return undefined;
  const invite = account.invite_code ? getInvite(account.invite_code) : undefined;
  try {
    const { seerrUserId } = await importJellyfinUser(account.user_id);
    if (invite) {
      const quotas = {
        movieLimit: invite.movie_limit ?? undefined,
        movieDays: invite.movie_days ?? undefined,
        tvLimit: invite.tv_limit ?? undefined,
        tvDays: invite.tv_days ?? undefined,
      };
      if (Object.values(quotas).some((v) => v !== undefined)) await setUserQuotas(seerrUserId, quotas);
    }
    // Stored only once quotas are applied, so a quota failure is retried too.
    db.prepare('UPDATE accounts SET seerr_user_id = ?, seerr_warning = NULL WHERE user_id = ?').run(seerrUserId, account.user_id);
    return undefined;
  } catch (err) {
    const warning = (err as Error).message.slice(0, 300);
    db.prepare('UPDATE accounts SET seerr_warning = ? WHERE user_id = ?').run(warning, account.user_id);
    return warning;
  }
}

export function revokeInvite(code: string) {
  return db.prepare("UPDATE invites SET revoked_at = datetime('now') WHERE code = ? AND used_at IS NULL AND revoked_at IS NULL").run(code).changes === 1;
}

export const getAccount = (userId: string) =>
  db.prepare('SELECT * FROM accounts WHERE user_id = ?').get(userId) as AccountRow | undefined;

/** Extends (or removes) an account's expiry and re-enables it if expiry had disabled it. */
export async function extendAccount(userId: string, days: number | null) {
  const account = getAccount(userId);
  if (!account) throw new InviteError('No invited account with that id.', 404);
  const base = account.expires_at && Date.parse(account.expires_at) > Date.now() ? Date.parse(account.expires_at) : Date.now();
  const expiresAt = days === null ? null : iso(new Date(base + days * 86_400_000));
  if (account.disabled_at) await setUserDisabled(userId, false);
  db.prepare('UPDATE accounts SET expires_at = ?, disabled_at = NULL WHERE user_id = ?').run(expiresAt, userId);
  return getAccount(userId)!;
}

/** Disables accounts whose time is up. Runs hourly; safe to run any time. */
export async function disableExpiredAccounts(log?: { warn: (o: object, m: string) => void; info: (o: object, m: string) => void }) {
  const due = db
    .prepare('SELECT * FROM accounts WHERE expires_at IS NOT NULL AND disabled_at IS NULL AND expires_at < ?')
    .all(iso(new Date())) as unknown as AccountRow[];
  for (const a of due) {
    try {
      await setUserDisabled(a.user_id, true);
      db.prepare("UPDATE accounts SET disabled_at = datetime('now') WHERE user_id = ?").run(a.user_id);
      log?.info({ user: a.name }, 'account expired and disabled');
    } catch (err) {
      if (err instanceof JellyfinAdminError && err.status === 404) {
        // Deleted in Jellyfin already: nothing left to turn off, so stop retrying every hour.
        db.prepare("UPDATE accounts SET disabled_at = datetime('now') WHERE user_id = ?").run(a.user_id);
        continue;
      }
      log?.warn({ err, user: a.name }, 'could not disable expired account');
    }
  }
  return due.length;
}

// ---- Weekly music limit ----

/** Albums this user requested in the last 7 days (declined and failed requests don't count). */
export function musicAlbumsUsed(userId: string): number {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(album_count), 0) AS n FROM music_requests
       WHERE user_id = ? AND status NOT IN ('declined', 'failed') AND created_at > datetime('now', '-7 days')`,
    )
    .get(userId) as { n: number };
  return row.n;
}

export function musicLimitStatus(userId: string) {
  const limit = getAccount(userId)?.music_weekly_limit ?? undefined;
  const used = musicAlbumsUsed(userId);
  return { limit, used, remaining: limit === undefined ? undefined : Math.max(0, limit - used), days: 7 };
}
