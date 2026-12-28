// Invite routes.
// Admin (Jellyfin admins only): libraries, create/list/revoke invites, list/extend invited accounts.
// Public: the sign-up page at /invite/<code> and its form post (no Jellyfin token: that's the point).
// Signed-in users: GET /api/me/limits ("x of y left this week").
import { APP_NAME } from '../brand.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { features } from '../config.js';
import { db } from '../db.js';
import {
  acceptInvite,
  accountToApi,
  createInvite,
  disableExpiredAccounts,
  ensureSeerrAccount,
  extendAccount,
  getAccount,
  getInvite,
  InviteError,
  inviteStatus,
  inviteToApi,
  musicLimitStatus,
  revokeInvite,
  type AccountRow,
  type InviteRow,
} from '../invites.js';
import { createHash } from 'node:crypto';
import { normalizeId } from '../jellyfin.js';
import { listLibraries } from '../jellyfinAdmin.js';
import { findSeerrUserId, userQuotaStatus } from '../seerr.js';

const limit = z.number().int().min(1).max(1000);
// Movie/TV: 0 = unlimited (Seerr), otherwise a limit needs a number of days and vice versa.
const videoLimit = z.number().int().min(0).max(1000);
const createBody = z
  .object({
  note: z.string().trim().max(80).optional(),
  libraryIds: z.array(z.string().min(1).max(64)).min(1).max(50),
  accountDays: z.number().int().min(1).max(3650).optional(),
  musicWeeklyLimit: limit.optional(),
  movieLimit: videoLimit.optional(),
  movieDays: z.number().int().min(1).max(365).optional(),
  tvLimit: videoLimit.optional(),
  tvDays: z.number().int().min(1).max(365).optional(),
})
  .refine((b) => (b.movieLimit ? b.movieDays !== undefined : b.movieDays === undefined), { message: 'Movie limit and days go together' })
  .refine((b) => (b.tvLimit ? b.tvDays !== undefined : b.tvDays === undefined), { message: 'TV limit and days go together' });
const acceptBody = z.object({ username: z.string().max(64), password: z.string().max(256) });
const extendBody = z.object({ days: z.number().int().min(1).max(3650).nullable() });

function requireAdmin(req: FastifyRequest, reply: FastifyReply) {
  if (!req.user?.isAdmin) {
    reply.code(403).send({ error: 'Only admins can manage invites' });
    return false;
  }
  if (!features.invites) {
    reply.code(503).send({ error: 'Invites need JELLYFIN_ADMIN_API_KEY in the server settings' });
    return false;
  }
  return true;
}

/** The public address people open, e.g. https://myserver.example.com/twuanflix. */
function publicBase(req: FastifyRequest) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, '');
  const proto = String(req.headers['x-forwarded-proto'] ?? 'http').split(',')[0];
  return `${proto}://${req.headers['x-forwarded-host'] ?? req.headers.host}`;
}

// A few tries per address per hour on the public page, so codes and passwords can't be hammered.
const attempts = new Map<string, number[]>();
// Note: cf-connecting-ip is set by Cloudflare at its edge, so it's trustworthy through the tunnel.
// Someone reaching the port directly (LAN) could fake it; codes are unguessable regardless.
function allowAttempt(ip: string, max: number) {
  const now = Date.now();
  // Forget addresses with no recent tries, so the map can't grow forever.
  if (attempts.size > 5000) for (const [k, v] of attempts) if (!v.some((t) => now - t < 3_600_000)) attempts.delete(k);
  const recent = (attempts.get(ip) ?? []).filter((t) => now - t < 3_600_000);
  if (recent.length >= max) return false;
  recent.push(now);
  attempts.set(ip, recent);
  return true;
}
const lastRetry = new Map<string, number>();
function retryDue(userId: string) {
  const last = lastRetry.get(userId) ?? 0;
  if (Date.now() - last < 600_000) return false;
  lastRetry.set(userId, Date.now());
  return true;
}
const clientIp = (req: FastifyRequest) => String(req.headers['cf-connecting-ip'] ?? req.ip);

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export async function inviteRoutes(app: FastifyInstance) {
  // ---------- Admin ----------
  app.get('/api/admin/libraries', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return { libraries: await listLibraries() };
  });

  app.post('/api/invites', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const body = createBody.parse(req.body);
    const invite = createInvite(req.user!.name, body);
    reply.code(201);
    return { invite: inviteToApi(invite), url: `${publicBase(req)}/invite/${invite.code}` };
  });

  app.get('/api/invites', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const rows = db.prepare('SELECT * FROM invites ORDER BY created_at DESC LIMIT 100').all() as unknown as InviteRow[];
    return { invites: rows.map((r) => ({ ...inviteToApi(r), url: `${publicBase(req)}/invite/${r.code}` })) };
  });

  app.delete<{ Params: { code: string } }>('/api/invites/:code', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    if (!revokeInvite(req.params.code)) return reply.code(404).send({ error: 'No unused invite with that code' });
    return reply.code(204).send();
  });

  // The admin has cleaned up after a half-made sign-up: clear the "Needs attention" note.
  app.post<{ Params: { code: string } }>('/api/invites/:code/resolve', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const done = db.prepare('UPDATE invites SET problem = NULL WHERE code = ? AND problem IS NOT NULL').run(req.params.code);
    if (done.changes !== 1) return reply.code(404).send({ error: 'Nothing to clear for that invite' });
    return reply.code(204).send();
  });

  app.get('/api/accounts', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const rows = db.prepare('SELECT * FROM accounts ORDER BY created_at DESC').all() as unknown as AccountRow[];
    return { accounts: rows.map(accountToApi) };
  });

  app.post<{ Params: { userId: string } }>('/api/accounts/:userId/extend', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const { days } = extendBody.parse(req.body);
    return { account: accountToApi(await extendAccount(normalizeId(req.params.userId), days)) };
  });

  // ---------- Signed-in users ----------
  app.get('/api/me/limits', async (req) => {
    const user = req.user!;
    const music = user.isAdmin ? { used: 0, days: 7 } : musicLimitStatus(user.id);
    let video;
    if (features.videoRequests) {
      // Invited accounts whose Jellyseerr setup failed at sign-up get another try (at most every 10 min).
      let account = getAccount(user.id);
      if (account && !account.seerr_user_id && retryDue(user.id)) {
        await ensureSeerrAccount(account);
        account = getAccount(user.id);
      }
      // Everyone else (family who were here before invites): look them up in Seerr, never import.
      const seerrUserId = account?.seerr_user_id ?? (account ? undefined : await findSeerrUserId(user).catch(() => undefined));
      if (seerrUserId) video = await userQuotaStatus(seerrUserId).catch(() => undefined);
    }
    return { music, movie: video?.movie, tv: video?.tv };
  });

  // ---------- Public sign-up page ----------
  app.get<{ Params: { code: string } }>('/invite/:code', async (req, reply) => {
    reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer').type('text/html; charset=utf-8');
    if (!allowAttempt(clientIp(req), 60)) return reply.code(429).send(page('Too many tries', '<h1>Too many tries</h1><p>Please wait an hour and try again.</p>'));
    const invite = getInvite(req.params.code);
    if (!features.invites || !invite || inviteStatus(invite) !== 'unused') {
      return reply.code(410).send(page('This link has expired', '<h1>This link has expired</h1><p>This invite has already been used or has expired. Ask whoever sent it for a new one.</p>'));
    }
    const html = signUpPage(invite);
    // Only our own inline script may run, the page can't be framed, and it can only talk to us.
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? '';
    const hash = createHash('sha256').update(script).digest('base64');
    reply.header(
      'Content-Security-Policy',
      `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${hash}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
    );
    return reply.send(html);
  });

  app.post<{ Params: { code: string } }>('/invite/:code', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    // 10 sign-up tries per address per hour (tests raise it with INVITE_TRIES_PER_HOUR).
    if (!allowAttempt(clientIp(req), Number(process.env.INVITE_TRIES_PER_HOUR) || 10)) {
      return reply.code(429).send({ error: 'Too many tries. Please wait an hour and try again.' });
    }
    const { username, password } = acceptBody.parse(req.body);
    try {
      const result = await acceptInvite(req.params.code, username, password);
      if (result.seerrWarning) req.log.warn({ warning: result.seerrWarning }, 'invite: Seerr setup failed');
      return {
        name: result.name,
        iosUrl: process.env.INVITE_IOS_URL || undefined,
        androidUrl: process.env.INVITE_ANDROID_URL || undefined,
      };
    } catch (err) {
      if (err instanceof InviteError) {
        if (err.status >= 500) req.log.error({ detail: err.detail }, 'invite sign-up failed');
        return reply.code(err.status).send({ error: err.message });
      }
      req.log.error({ err }, 'invite sign-up failed');
      return reply.code(500).send({ error: 'Something went wrong creating your account. Try again later, or ask whoever invited you.' });
    }
  });

  // Disable expired accounts every hour (and shortly after start).
  if (features.invites) {
    const run = () => disableExpiredAccounts(app.log).catch((err) => app.log.warn({ err }, 'expiry check failed'));
    // Tests shorten these; normally 30 s after start, then hourly.
    setTimeout(run, Number(process.env.EXPIRY_FIRST_CHECK_MS) || 30_000).unref();
    setInterval(run, Number(process.env.EXPIRY_CHECK_MS) || 3_600_000).unref();
  }
}

// ---------- HTML ----------
function page(title: string, body: string, script = '') {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(title)} · ${APP_NAME}</title>
<style>
:root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;background:#0B0B0F;color:#F4F4F7;font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
main{max-width:420px;margin:0 auto;padding:48px 24px}h1{font-size:28px;margin:0 0 8px;font-weight:800}p{color:#A0A0B0;margin:0 0 16px}
label{display:block;color:#A0A0B0;font-size:13px;margin:16px 0 4px}input{width:100%;padding:12px;border-radius:10px;border:1px solid #2A2A36;background:#16161D;color:#F4F4F7;font-size:16px}
button{width:100%;margin-top:24px;padding:14px;border:0;border-radius:999px;background:#8B7CFF;color:#0B0B0F;font-size:16px;font-weight:700}button:disabled{opacity:.4}
.err{color:#F87171;margin-top:12px;min-height:1.5em}.hint{color:#A0A0B0;font-size:13px;margin:4px 0 0}h1:focus{outline:none}.box{background:#16161D;border-radius:10px;padding:16px;margin:16px 0}a{color:#8B7CFF}
</style></head><body><main>${body}</main>${script}</body></html>`;
}

export function signUpPage(invite: InviteRow) {
  const hello = invite.note ? `Hi ${escapeHtml(invite.note)}` : `Set up your ${APP_NAME} account`;
  // Jellyfin usernames like "admin" read oddly as a person's name; leave those out.
  const person = invite.created_by && !/^(admin|administrator|root|jellyfin|owner)$/i.test(invite.created_by) ? invite.created_by : undefined;
  const intro = person ? `${escapeHtml(person)} invited you to ${APP_NAME}, their app for music, movies and shows.` : `You've been invited to ${APP_NAME}, an app for music, movies and shows.`;
  const body = `<h1>${hello}</h1><p>${intro} Pick a username and password for your account.</p>
<form id="f" autocomplete="on">
<label for="u">Username</label><input id="u" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required minlength="3" maxlength="32" aria-describedby="uh">
<p class="hint" id="uh">Letters and numbers, at least 3. You'll use this to sign in.</p>
<label for="p">Password</label><input id="p" name="password" type="password" autocomplete="new-password" required minlength="8" aria-describedby="ph">
<p class="hint" id="ph">At least 8 characters.</p>
<label for="c">Password again</label><input id="c" type="password" autocomplete="new-password" required minlength="8">
<button id="b" type="submit">Create my account</button><div class="err" id="e" role="alert"></div></form>`;
  const script = `<script>
const inviter=${JSON.stringify(person ?? 'whoever invited you').replace(/</g, '\\u003c')};
const f=document.getElementById('f'),e=document.getElementById('e'),b=document.getElementById('b');
f.addEventListener('submit',async(ev)=>{ev.preventDefault();e.textContent='';
const u=f.username.value.trim(),p=f.password.value;
if(p!==document.getElementById('c').value){e.textContent="The passwords don't match.";return;}
b.disabled=true;b.textContent='Creating your account…';
try{const r=await fetch(location.pathname,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:u,password:p})});
const d=await r.json().catch(()=>({}));
if(!r.ok){e.textContent=d.error||'Something went wrong. Try again.';b.disabled=false;b.textContent='Create my account';return;}
const esc=(s)=>String(s).replace(/[&<>"']/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
let apps='';if(d.iosUrl)apps+='<p><a href="'+esc(d.iosUrl)+'">Get ${APP_NAME} for iPhone</a></p>';if(d.androidUrl)apps+='<p><a href="'+esc(d.androidUrl)+'">Get ${APP_NAME} for Android</a></p>';
if(!apps)apps='<p>Ask '+esc(inviter)+' how to get the ${APP_NAME} app on your phone.</p>';
const m=document.querySelector('main');m.innerHTML='<h1 tabindex="-1">Your account is ready</h1><div class="box"><p>Sign in to the app with:</p><p><strong>'+esc(d.name)+'</strong> and the password you just chose.</p></div>'+apps;m.querySelector('h1').focus();
}catch{e.textContent="Couldn't reach the server. Check your connection and try again.";b.disabled=false;b.textContent='Create my account';}});
</script>`;
  return page("You're invited", body, script);
}
