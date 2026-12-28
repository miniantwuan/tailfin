// Admin pages in the browser, for Jellyfin admins only: what the server is doing and how it is set up,
// and beets without a terminal. Registered only when ADMIN_PAGE isn't "off", so with it off every path
// here is a 404.
//
// Paths are relative to wherever the server is mounted: /admin directly, or /twuanflix/admin through a
// reverse proxy that strips its prefix. Nothing here starts with /api/, so the app's Jellyfin-token
// check doesn't apply; the page uses its own cookie (adminAuth.ts).
//   GET  /admin                  the page: sign-in form, or the admin pages once signed in
//   POST /admin/sign-in          { username, password } → sets the session cookie
//   POST /admin/sign-out         ends the session
//   GET  /admin/overview         the server, what is switched on and what each off feature still needs
//   GET  /admin/beets            the beets helper's state, what can be asked of it, recent jobs
//   POST /admin/beets/jobs       { action, args } → queues one read-only job for the helper
//   GET  /admin/beets/jobs/:id   one job with its output
//   GET  /admin/problems         problems people reported with a song, episode or movie (routes/problems.ts)
//   POST /admin/problems/test-notice  sends one test notice to REPORT_NOTIFY_URL
//   POST /admin/problems/:id     { status: 'done' | 'dismissed' | 'open' } → marks one report; changes nothing else
// The beets helper's side (shared secret, like the librarian; only when LIBRARIAN_TOKEN is set):
//   POST /hooks/beets/next       its status; answers with the next job, waiting up to 25 s for one
//   POST /hooks/beets/result     { id, ok, output }
//
// Nothing here shows a key, token or password: settings are reported as set or missing, by name.
import { APP_NAME } from '../brand.js';
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { config, features } from '../config.js';
import { db } from '../db.js';
import {
  allowAttempt,
  createSession,
  deleteSession,
  noStore,
  readCookie,
  sameOrigin,
  SESSION_HOURS,
  setCookie,
  signedIn,
  signInJellyfinAdmin,
  wrongTries,
} from '../adminAuth.js';
import { ACTIONS, AgentStatus, agentSeen, agentState, finishJob, getJob, isAction, jobToApi, queueJob, QueueFullError, recentJobs, takeJob, waitForJob } from '../beetsAgent.js';
import { genreCorrections } from '../genreCorrections.js';
import { soundCount } from '../sound.js';
import { serverCommit, serverVersion } from '../version.js';
import { authorized, LAST_RUN_KEY } from './librarian.js';
import { decideProblem, openProblemCount, problemList, testNotice } from './problems.js';
import { sendNotice } from '../notify.js';

export const ADMIN_PATH = '/admin';
const startedAt = new Date();

const signInBody = z.object({ username: z.string().trim().min(1).max(128), password: z.string().max(256) });
const jobBody = z.object({ action: z.string().max(40), args: z.unknown().optional() });
const problemBody = z.object({ status: z.enum(['done', 'dismissed', 'open']) });
const resultBody = z.object({ id: z.number().int().positive(), ok: z.boolean(), output: z.string().max(2_000_000).default('') });

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;

/** One line per optional part of the server: on or off, and the settings (by name) an off one still needs. */
function featureList() {
  const missing = (names: Record<string, unknown>) => Object.entries(names).filter(([, v]) => !v).map(([k]) => k);
  const tokenOk = Boolean(config.librarianToken && config.librarianToken.length >= 32);
  const row = (name: string, on: boolean, needs: string[], note?: string) => ({ name, on, needs: on ? [] : needs, ...(note && !on ? { note } : {}) });
  return [
    row('Movie and TV requests', features.videoRequests, missing({ SEERR_URL: config.seerrUrl, SEERR_API_KEY: config.seerrApiKey })),
    row('Music requests', features.musicRequests, missing({ LIDARR_URL: config.lidarrUrl, LIDARR_API_KEY: config.lidarrApiKey })),
    row('Invite links', features.invites, missing({ JELLYFIN_ADMIN_API_KEY: config.jellyfinAdminApiKey })),
    row('Notices for new problem reports', features.reportNotices, missing({ REPORT_NOTIFY_URL: config.reportNotifyUrl })),
    row('Error reports and feedback', features.errorReports, missing({ GITHUB_TOKEN: config.githubToken, GITHUB_REPO: config.githubRepo })),
    row(
      'Librarian (tags new music)',
      features.librarian,
      missing({ LIBRARIAN_TOKEN: tokenOk, JELLYFIN_ADMIN_API_KEY: config.jellyfinAdminApiKey }),
      config.librarianToken && !tokenOk ? 'LIBRARIAN_TOKEN is shorter than 32 characters.' : undefined,
    ),
    row('Sound analysis', features.soundAnalysis, missing({ LIBRARIAN_TOKEN: tokenOk })),
    row('Beets in the browser', features.beetsHelper, missing({ LIBRARIAN_TOKEN: tokenOk })),
    row(
      'Full-quality video downloads',
      features.remux,
      missing({ REMUX_PUBLIC_URL: config.remuxPublicUrl }),
      config.remuxPublicUrl ? "ffmpeg didn't run when the server started." : undefined,
    ),
  ];
}

function overview(app: FastifyInstance) {
  const corrections = genreCorrections();
  const lastRun = db.prepare('SELECT value FROM kv WHERE key = ?').get(LAST_RUN_KEY) as { value: string } | undefined;
  return {
    server: { version: serverVersion, commit: serverCommit, startedAt: startedAt.toISOString(), node: process.version },
    features: featureList(),
    // Addresses only, as set in the server's settings. Never keys.
    addresses: [
      { name: 'Jellyfin', value: config.jellyfinUrl },
      { name: 'Jellyfin, for phones away from home', value: config.jellyfinPublicUrl },
      { name: 'This server, for phones away from home', value: config.twuanflixPublicUrl ?? process.env.PUBLIC_URL },
      { name: 'Seerr', value: config.seerrUrl },
      { name: 'Lidarr', value: config.lidarrUrl },
    ].map((a) => ({ name: a.name, value: a.value || null })),
    numbers: [
      { name: 'Problem reports waiting', value: openProblemCount() },
      { name: 'Music requests waiting for approval', value: count("SELECT COUNT(*) AS n FROM music_requests WHERE status = 'pending'") },
      { name: 'Invite links not used yet', value: count("SELECT COUNT(*) AS n FROM invites WHERE used_at IS NULL AND revoked_at IS NULL AND link_expires_at > datetime('now')") },
      { name: 'Accounts made from invites', value: count('SELECT COUNT(*) AS n FROM accounts') },
      { name: 'Songs with sound measurements', value: soundCount() },
      { name: 'Genre corrections (artists, albums, aliases)', value: `${corrections.artists.size}, ${corrections.albums.size}, ${corrections.aliases.size}` },
    ],
    librarian: lastRun ? JSON.parse(lastRun.value) : null,
    // Other admin pages on this server, when they are switched on.
    pages: app.hasRoute({ method: 'GET', url: '/admin/finder' }) ? [{ name: 'Music finder', path: 'finder' }] : [],
  };
}

export async function adminRoutes(app: FastifyInstance) {
  // The beets helper's side. Registered whenever the shared secret is set, even with the pages off, so
  // switching the pages on later needs no change on the beets machine.
  if (features.beetsHelper) {
    app.post('/hooks/beets/next', async (req, reply) => {
      if (!authorized(req.headers.authorization)) return reply.code(401).send({ error: 'Wrong librarian token' });
      agentSeen(AgentStatus.parse(req.body ?? {}));
      let job = takeJob();
      if (!job) {
        // The helper hung up (stopped or restarted): stop waiting, and don't hand a job to nobody.
        const socket = req.raw.socket;
        let hungUp: () => void = () => undefined;
        await waitForJob(25_000, (stop) => socket.once('close', (hungUp = stop)));
        socket.removeListener('close', hungUp);
        if (socket.destroyed) return reply;
        job = takeJob();
      }
      return { job: job ? { id: job.id, action: job.action, args: JSON.parse(job.args) } : null };
    });

    app.post('/hooks/beets/result', { bodyLimit: 4 * 1024 * 1024 }, async (req, reply) => {
      if (!authorized(req.headers.authorization)) return reply.code(401).send({ error: 'Wrong librarian token' });
      const body = resultBody.parse(req.body);
      const saved = finishJob(body.id, body.ok, body.output);
      req.log.info({ job: body.id, ok: body.ok, saved }, 'beets helper: job finished');
      return reply.code(saved ? 200 : 404).send({ saved });
    });
  }

  if (!features.adminPage) return;

  const sendPage = (req: FastifyRequest, reply: FastifyReply) => {
    noStore(reply);
    const session = signedIn(req);
    const html = session ? adminPage(session.name) : signInPage();
    // Only our own inline script may run, the page can't be framed, and it can only talk to us.
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? '';
    const hash = createHash('sha256').update(script).digest('base64');
    reply
      .type('text/html; charset=utf-8')
      .header(
        'Content-Security-Policy',
        `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${hash}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
      );
    return reply.send(html);
  };
  app.get(ADMIN_PATH, sendPage);
  app.get(`${ADMIN_PATH}/`, sendPage);

  app.post(`${ADMIN_PATH}/sign-in`, async (req, reply) => {
    noStore(reply);
    if (!sameOrigin(req)) return reply.code(403).send({ error: 'Open this page again and sign in from there.' });
    // 10 sign-in tries per address per hour (tests raise it with ADMIN_TRIES_PER_HOUR).
    if (!allowAttempt(req.ip, Number(process.env.ADMIN_TRIES_PER_HOUR) || 10)) {
      return reply.code(429).send({ error: 'Too many tries. Wait an hour and try again.' });
    }
    const parsed = signInBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Enter your username and password.' });
    const name = parsed.data.username.toLowerCase();
    const maxWrong = Number(process.env.ADMIN_WRONG_PER_ACCOUNT) || 2; // tests raise it
    if (wrongTries(name).length >= maxWrong) {
      return reply.code(429).send({ error: "Too many wrong passwords for this account. Wait 15 minutes, so Jellyfin doesn't lock it." });
    }
    let result;
    try {
      result = await signInJellyfinAdmin(parsed.data.username, parsed.data.password, (err) =>
        req.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'admin sign-in: ending the Jellyfin session failed'),
      );
    } catch (err) {
      req.log.warn({ err }, 'admin sign-in: Jellyfin unreachable');
      return reply.code(502).send({ error: "Couldn't reach Jellyfin to check your sign-in. Try again in a minute." });
    }
    if (!result.ok && result.reason === 'wrong') {
      wrongTries(name).push(Date.now());
      return reply.code(401).send({ error: 'Wrong username or password.' });
    }
    if (!result.ok && result.reason === 'refused') {
      return reply.code(403).send({ error: 'Jellyfin refused this account. It may be disabled or not allowed to sign in from here.' });
    }
    if (!result.ok) return reply.code(403).send({ error: 'This page is for admins only.', notAdmin: true });
    setCookie(reply, req, createSession(result.userId, result.name), SESSION_HOURS * 3600);
    req.log.info({ user: result.name }, 'admin: signed in');
    return { name: result.name };
  });

  app.post(`${ADMIN_PATH}/sign-out`, async (req, reply) => {
    noStore(reply);
    if (!sameOrigin(req)) return reply.code(403).send({ error: 'Open this page again and sign out from there.' });
    deleteSession(readCookie(req));
    setCookie(reply, req, '', 0);
    return reply.code(204).send();
  });

  /** Everything below needs the cookie. Answers 401 itself and returns undefined when it's missing. */
  const need = (req: FastifyRequest, reply: FastifyReply) => {
    noStore(reply);
    const session = signedIn(req);
    if (!session) reply.code(401).send({ error: 'Sign in again to see this page.' });
    return session;
  };

  app.get(`${ADMIN_PATH}/overview`, async (req, reply) => {
    if (!need(req, reply)) return reply;
    return overview(app);
  });

  app.get(`${ADMIN_PATH}/beets`, async (req, reply) => {
    if (!need(req, reply)) return reply;
    return {
      enabled: features.beetsHelper,
      helper: agentState(),
      actions: Object.entries(ACTIONS).map(([id, a]) => ({ id, title: a.title })),
      jobs: recentJobs().map((j) => jobToApi(j)),
    };
  });

  app.post(`${ADMIN_PATH}/beets/jobs`, async (req, reply) => {
    const session = need(req, reply);
    if (!session) return reply;
    if (!sameOrigin(req)) return reply.code(403).send({ error: 'Open this page again and try from there.' });
    if (!features.beetsHelper) return reply.code(409).send({ error: "Beets isn't connected to this server yet." });
    const body = jobBody.safeParse(req.body);
    if (!body.success || !isAction(body.data.action)) return reply.code(400).send({ error: "That isn't something beets can be asked here." });
    const args = ACTIONS[body.data.action].args.safeParse(body.data.args ?? {});
    if (!args.success) return reply.code(400).send({ error: body.data.action === 'search' ? 'Type what to search for.' : 'Something was missing. Try again.' });
    try {
      const job = queueJob(body.data.action, args.data, session.name);
      req.log.info({ user: session.name, job: job.id, action: job.action }, 'admin: beets job queued');
      return reply.code(202).send(jobToApi(job));
    } catch (err) {
      if (err instanceof QueueFullError) return reply.code(429).send({ error: 'Lots of beets jobs are waiting already. Try again once some are done.' });
      throw err;
    }
  });

  app.get(`${ADMIN_PATH}/beets/jobs/:id`, async (req, reply) => {
    if (!need(req, reply)) return reply;
    const id = Number((req.params as { id: string }).id);
    const job = Number.isInteger(id) && id > 0 ? getJob(id) : undefined;
    if (!job) return reply.code(404).send({ error: "That job isn't kept any more." });
    return jobToApi(job, true);
  });

  // Problems people reported from the app. Marking one only changes the report: nothing is downloaded,
  // searched for or deleted because of it.
  app.get(`${ADMIN_PATH}/problems`, async (req, reply) => {
    if (!need(req, reply)) return reply;
    // Where the admin's browser reaches Jellyfin, for "Open in Jellyfin" links.
    return { ...problemList(), notices: features.reportNotices, jellyfinUrl: (config.jellyfinPublicUrl || config.jellyfinUrl || '').replace(/\/+$/, '') || null };
  });

  // Sends one test notice to REPORT_NOTIFY_URL, so the setup can be checked without a real report.
  app.post(`${ADMIN_PATH}/problems/test-notice`, async (req, reply) => {
    const session = need(req, reply);
    if (!session) return reply;
    if (!sameOrigin(req)) return reply.code(403).send({ error: 'Open this page again and try from there.' });
    if (!features.reportNotices) return reply.code(409).send({ error: "Notices aren't set up on this server yet." });
    const sent = await sendNotice(testNotice(session.name), req.log);
    if (!sent) return reply.code(502).send({ error: "The notice couldn't be sent. Check REPORT_NOTIFY_URL in the server's .env file." });
    return { sent: true };
  });

  app.post(`${ADMIN_PATH}/problems/:id`, async (req, reply) => {
    const session = need(req, reply);
    if (!session) return reply;
    if (!sameOrigin(req)) return reply.code(403).send({ error: 'Open this page again and try from there.' });
    const id = Number((req.params as { id: string }).id);
    const body = problemBody.safeParse(req.body);
    if (!Number.isInteger(id) || id <= 0 || !body.success) return reply.code(400).send({ error: 'Something was missing. Try again.' });
    const report = decideProblem(id, body.data.status, session.name);
    if (!report) return reply.code(404).send({ error: "That report isn't kept any more." });
    req.log.info({ user: session.name, report: id, status: body.data.status }, 'admin: problem report marked');
    return report;
  });
}

// ---------- HTML ----------
// Values copied from app/src/lib/theme.ts (the server can't import it): colors, type, space, radius, touch.
// DESIGN.md §3, "Admin pages the server shows".
const CSS = `
:root{color-scheme:dark}*{box-sizing:border-box}
body{margin:0;background:#0B0B0F;color:#F4F4F7;font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
main{max-width:960px;margin:0 auto;padding:24px 16px 48px}
.narrow{max-width:420px;padding-top:32px}
h1{font-size:28px;font-weight:800;margin:0 0 8px;line-height:1.2}h1:focus,h2:focus{outline:none}
h2{font-size:20px;font-weight:700;margin:24px 0 12px;line-height:1.3}
h3{font-size:15px;font-weight:700;margin:0;line-height:1.45}
p{margin:0 0 16px}.label{font-size:13px;color:#A0A0B0}.small{font-size:12px;color:#A0A0B0}
label{display:block;font-size:13px;line-height:18px;color:#A0A0B0;margin:16px 0 4px}
input,select{display:block;width:100%;height:48px;margin:0;padding:0 12px;border-radius:10px;border:1px solid #2A2A36;background:#16161D;color:#F4F4F7;font:inherit;font-size:16px}
button{min-height:48px;padding:0 24px;line-height:1.2;border:0;border-radius:999px;font:inherit;font-weight:700;cursor:pointer}
button:disabled{opacity:.4;cursor:default}
button:focus-visible,input:focus-visible,select:focus-visible,a:focus-visible{outline:3px solid #F4F4F7;outline-offset:2px}
.primary{background:#8B7CFF;color:#0B0B0F}.wide{width:100%;margin-top:24px}
.secondary{background:#1F1F29;color:#F4F4F7}
.err{color:#F87171;margin-top:12px;min-height:1.45em}
a{color:#F4F4F7}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
[hidden]{display:none!important}
.linkbtn{display:inline-flex;align-items:center;min-height:44px;padding:0 2px;border-radius:4px;background:none;color:#F4F4F7;font:inherit;font-weight:600;text-decoration:underline;text-underline-offset:3px}
header{display:flex;align-items:center;gap:16px;flex-wrap:wrap;margin-bottom:8px}
header .who{margin-left:auto;display:flex;align-items:center;gap:12px}
nav{display:flex;gap:8px;flex-wrap:wrap;border-bottom:1px solid #2A2A36;padding-bottom:12px}
nav button{min-height:44px;padding:0 20px;background:#16161D;color:#A0A0B0}
nav button[aria-selected=true]{background:#1F1F29;color:#F4F4F7;box-shadow:inset 0 0 0 1px #8B7CFF}
.card{background:#16161D;border-radius:16px;padding:16px;margin-bottom:12px}.card>:last-child{margin-bottom:0}.card>p:only-child{margin:0}
.card.list{padding:4px 16px}
dl{display:grid;grid-template-columns:300px 1fr;gap:8px 24px;margin:0}
dt{color:#A0A0B0}dd{margin:0;overflow-wrap:anywhere}
ul.rows{list-style:none;margin:0;padding:0}
ul.rows li{display:flex;align-items:center;gap:12px 16px;flex-wrap:wrap;min-height:64px;padding:12px 0;border-top:1px solid #2A2A36}
ul.rows li:first-child{border-top:0}
ul.rows .label{display:block}
.rows button.secondary{min-height:44px;min-width:150px;padding:0 20px}
.grow{flex:1 1 240px;min-width:0}
.badge{display:inline-block;padding:2px 10px;border-radius:999px;font-size:12px;font-weight:700;white-space:nowrap;background:#1F1F29;color:#A0A0B0}
.badge.good{color:#4ADE80}.badge.warn{color:#FBBF24}.badge.bad{color:#F87171}
code{font:13px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:#1F1F29;border-radius:4px;padding:1px 5px}
.acts{display:flex;gap:8px;flex-wrap:wrap}
.search{display:grid;grid-template-columns:160px 1fr 150px;gap:12px;align-items:end}
.search label{margin-top:0}.search button{width:100%}
@media (max-width:640px){.search{grid-template-columns:1fr}dl{grid-template-columns:1fr;gap:2px}dd{margin-bottom:8px}dd:last-child{margin-bottom:0}.rows .acts,.rows button.secondary{width:100%}}
#b-result-s{margin:0}
pre{margin:12px 0 0!important;padding:12px;background:#0B0B0F;border:1px solid #2A2A36;border-radius:10px;font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere;max-height:60vh;overflow:auto}
pre:focus-visible{outline:3px solid #F4F4F7;outline-offset:2px}
details.sec{border-top:1px solid #2A2A36}details.sec:first-child{border-top:0}
details.sec summary{display:flex;align-items:center;gap:12px;min-height:48px;cursor:pointer;font-weight:600;list-style:none;border-radius:4px}
details.sec summary::-webkit-details-marker{display:none}
details.sec summary::before{content:'';flex:0 0 auto;width:7px;height:7px;border-right:2px solid #A0A0B0;border-bottom:2px solid #A0A0B0;transform:rotate(-45deg);transition:transform .15s}
details.sec[open] summary::before{transform:rotate(45deg)}
details.sec summary:focus-visible{outline:3px solid #F4F4F7;outline-offset:2px}
details.sec summary .grow{flex:1 1 auto}
details.sec.none summary{color:#A0A0B0;font-weight:400}
details.sec pre{margin:0 0 12px!important;max-height:50vh}
#b-secs{margin-top:4px}#b-intro{margin:12px 0 0;white-space:pre-line;font-size:13px;color:#A0A0B0}
@media (prefers-reduced-motion:reduce){details.sec summary::before{transition:none}}
.rows li.report{align-items:flex-start}
.report p{margin:8px 0 0;overflow-wrap:anywhere}.report .badge{margin-top:8px}
.report .acts{align-self:center}
nav .count{display:inline-block;min-width:20px;margin-left:8px;padding:1px 6px;border-radius:999px;background:#8B7CFF;color:#0B0B0F;font-size:12px;font-weight:700;text-align:center}
.jobbtn{display:block;width:100%;text-align:left;min-height:28px;padding:0;border-radius:4px;background:none;color:#F4F4F7;font-weight:600}
`;

function page(title: string, body: string, script: string, cls = '') {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(title)} · ${APP_NAME}</title><style>${CSS}</style></head>
<body><main${cls ? ` class="${cls}"` : ''}>${body}</main>${script}</body></html>`;
}

// The page talks to "<this page>/…": paths relative to wherever the proxy mounted us.
const BASE_JS = `const base=location.pathname.replace(/\\/+$/,'');`;

export function signInPage() {
  const body = `<h1>${APP_NAME} admin</h1><p class="label">Sign in with a Jellyfin admin account.</p>
<form id="f" novalidate>
<label for="u">Username</label><input id="u" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required maxlength="128">
<label for="p">Password</label><input id="p" name="password" type="password" autocomplete="current-password" maxlength="256">
<button id="b" class="primary wide" type="submit">Sign in</button><div class="err" id="e" role="alert" aria-live="polite"></div></form>`;
  const script = `<script>
${BASE_JS}
const f=document.getElementById('f'),e=document.getElementById('e'),b=document.getElementById('b');
f.addEventListener('submit',async(ev)=>{ev.preventDefault();e.textContent='';
const u=f.username.value.trim(),p=f.password.value;
if(!u){e.textContent='Enter your username.';f.username.focus();return;}
b.disabled=true;b.textContent='Signing in…';
try{const r=await fetch(base+'/sign-in',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:u,password:p}),credentials:'same-origin'});
const d=await r.json().catch(()=>({}));
if(r.ok){location.reload();return;}
if(d.notAdmin){document.title='Admins only · ${APP_NAME}';const m=document.querySelector('main');m.textContent='';const h=document.createElement('h1');h.tabIndex=-1;h.textContent='This page is for admins only.';m.appendChild(h);h.focus();return;}
e.textContent=d.error||'Something went wrong. Try again.';
}catch{e.textContent="Couldn't reach the ${APP_NAME} server. Check your connection and try again.";}
b.disabled=false;b.textContent='Sign in';});
</script>`;
  return page('Sign in', body, script, 'narrow');
}

export function adminPage(name: string) {
  const body = `<header><h1>${APP_NAME} admin</h1><div class="who"><span class="label">Signed in as ${escapeHtml(name)}</span><button id="out" class="secondary" type="button">Sign out</button></div></header>
<nav role="tablist" aria-label="Admin pages">
<button role="tab" id="t-overview" aria-controls="p-overview" aria-selected="true" type="button">Overview</button>
<button role="tab" id="t-beets" aria-controls="p-beets" aria-selected="false" tabindex="-1" type="button">Beets</button>
<button role="tab" id="t-reports" aria-controls="p-reports" aria-selected="false" tabindex="-1" type="button">Reports<span class="count" id="r-count" hidden></span></button>
<span id="links" class="acts" style="margin-left:auto"></span>
</nav>
<div class="err" id="err" role="alert" aria-live="polite" style="min-height:0"></div>
<section id="p-overview" role="tabpanel" aria-labelledby="t-overview" tabindex="-1"><p class="label" id="o-load">Loading…</p></section>
<section id="p-beets" role="tabpanel" aria-labelledby="t-beets" tabindex="-1" hidden>
<h2>Beets helper</h2><div class="card" id="b-status"><p class="label">Loading…</p></div>
<div id="b-tools" hidden>
<h2>Look something up</h2>
<p class="label">These only read. Nothing here changes your music files or the beets library.</p>
<div class="card"><form id="b-search" class="search" novalidate>
<div><label for="b-kind">Look in</label><select id="b-kind"><option value="albums">Albums</option><option value="songs">Songs</option></select></div>
<div><label for="b-q">Search the beets library</label><input id="b-q" maxlength="200" autocapitalize="none" spellcheck="false" placeholder="nirvana, or artist:nirvana year:1991"></div>
<button class="primary" type="submit">Search</button></form></div>
<div class="card list"><ul class="rows">
<li><div class="grow"><h3>Tag scan</h3><span class="label">Albums with no genre, missing songs or years, unmatched albums and other tag problems.</span></div><button class="secondary" type="button" data-action="tag-scan">Run tag scan</button></li>
<li><div class="grow"><h3>What the librarian would tag next</h3><span class="label">New and replaced album folders it would pick up on its next run. A preview only.</span></div><button class="secondary" type="button" data-action="librarian-preview">Preview</button></li>
<li><div class="grow"><h3>Librarian log</h3><span class="label">What each run tagged and what it couldn't.</span></div><div class="acts"><button class="secondary" type="button" data-action="log" data-name="librarian">Show log</button><button class="secondary" type="button" data-action="log" data-name="import">Show beets import log</button></div></li>
</ul></div>
<h2 id="b-result-h" tabindex="-1">Result</h2>
<div class="card"><p class="label" id="b-result-s" role="status" aria-live="polite">Nothing run yet.</p><p id="b-intro" hidden></p><div id="b-secs" hidden></div><pre id="b-out" tabindex="0" aria-label="Output" hidden></pre></div>
<h2>Recent</h2><div class="card list" id="b-jobcard"><ul class="rows" id="b-jobs"></ul></div><div class="card" id="b-nojobs"><p class="label">Nothing has been run from this page yet.</p></div>
</div></section>
<section id="p-reports" role="tabpanel" aria-labelledby="t-reports" tabindex="-1" hidden>
<h2 id="r-open-h" tabindex="-1">Waiting for you</h2>
<p class="label">Problems people reported with a song, episode or movie. Marking one only changes the report. Nothing is downloaded or deleted from here.</p>
<p class="label" id="r-status" role="status" aria-live="polite">Loading…</p>
<div class="card list" id="r-open-card" hidden><ul class="rows" id="r-open"></ul></div>
<div id="r-closed-box" hidden><h2>Recently closed</h2><div class="card list"><ul class="rows" id="r-closed"></ul></div></div>
<div id="n-card" hidden><h2>Notices</h2><div class="card"><p id="n-text" class="label" style="margin:0"></p><div id="n-box" style="margin-top:16px" hidden><button class="secondary" type="button" id="n-test">Send a test notice</button><div class="label" id="n-result" role="status" aria-live="polite"></div></div></div></div>
</section>`;
  const script = `<script>
${BASE_JS}
const $=(id)=>document.getElementById(id);
function el(tag,attrs,...kids){const n=document.createElement(tag);for(const k in attrs||{}){if(k==='text')n.textContent=attrs[k];else n.setAttribute(k,attrs[k]);}for(const c of kids)if(c)n.append(c);return n;}
function when(iso){const d=new Date(iso);return isNaN(d)?String(iso||''):d.toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'});}
function ago(iso){const ms=Date.now()-Date.parse(iso);if(!(ms>=0))return when(iso);const s=Math.floor(ms/1000),m=Math.floor(s/60),h=Math.floor(m/60),d=Math.floor(h/24);
return d>0?d+(d===1?' day ago':' days ago'):h>0?h+(h===1?' hour ago':' hours ago'):m>0?m+(m===1?' minute ago':' minutes ago'):'just now';}
function local(v){if(!v)return v;const d=new Date(v);return /^\\d{4}-\\d\\d-\\d\\dT/.test(v)&&!isNaN(d)?when(v):v;}
function fail(msg){$('err').textContent=msg||'';}
async function call(path,body){let r;try{r=await fetch(base+path,body?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),credentials:'same-origin'}:{credentials:'same-origin'});}
catch{throw new Error("Couldn't reach the ${APP_NAME} server. Check your connection and try again.");}
if(r.status===401){location.reload();throw new Error('Sign in again to see this page.');}
const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||'Something went wrong. Try again.');return d;}
function dl(pairs){const d=el('dl');for(const [k,v] of pairs){if(v==null||v==='')continue;d.append(el('dt',{text:k}),v instanceof Node?el('dd',null,v):el('dd',{text:String(v)}));}return d;}
function card(...kids){return el('div',{class:'card'},...kids);}
function badge(text,kind){return el('span',{class:'badge '+(kind||''),text});}

// ----- Tabs -----
const tabs=['overview','beets','reports'];let current='overview',beetsTimer=null;
function show(name,focus){current=name;for(const t of tabs){const on=t===name;$('t-'+t).setAttribute('aria-selected',String(on));$('t-'+t).tabIndex=on?0:-1;$('p-'+t).hidden=!on;}
fail('');history.replaceState(null,'','#'+name);if(focus)$('t-'+name).focus();
clearInterval(beetsTimer);beetsTimer=null;
if(name==='overview')loadOverview();else if(name==='reports')loadReports();else{loadBeets();beetsTimer=setInterval(()=>{if(!document.hidden)loadBeets(true);},15000);}}
for(const t of tabs){$('t-'+t).addEventListener('click',()=>show(t));
$('t-'+t).addEventListener('keydown',(ev)=>{const i=tabs.indexOf(t);if(ev.key==='ArrowRight'||ev.key==='ArrowLeft'){ev.preventDefault();show(tabs[(i+(ev.key==='ArrowRight'?1:tabs.length-1))%tabs.length],true);}});}
$('out').addEventListener('click',async()=>{try{await fetch(base+'/sign-out',{method:'POST',credentials:'same-origin'});}catch{}location.reload();});

// ----- Overview -----
async function loadOverview(){const p=$('p-overview');let o;
try{o=await call('/overview');}catch(e){p.textContent='';p.append(el('p',{class:'err',text:e.message}),el('button',{class:'secondary',type:'button',id:'o-retry',text:'Try again'}));$('o-retry').addEventListener('click',loadOverview);return;}
p.textContent='';
const links=$('links');links.textContent='';for(const l of o.pages||[])links.append(el('a',{class:'linkbtn',href:base+'/'+l.path,text:l.name}));
p.append(el('h2',{text:'Server'}),card(dl([['Version',o.server.version],['Commit',o.server.commit],['Running since',when(o.server.startedAt)+' ('+ago(o.server.startedAt)+')'],['Node',o.server.node]])));
const feats=el('ul',{class:'rows'});
for(const f of o.features){const li=el('li',null,el('div',{class:'grow'},el('h3',{text:f.name})),badge(f.on?'On':'Off',f.on?'good':''));
if(!f.on){const why=el('span',{class:'label'});if(f.note)why.append(f.note+' ');if(f.needs.length){why.append('Needs ');f.needs.forEach((n,i)=>{if(i)why.append(i===f.needs.length-1?' and ':', ');why.append(el('code',{text:n}));});why.append(" in the server's .env file.");}
if(why.childNodes.length)li.firstChild.append(why);}
feats.append(li);}
const fc=card(feats);fc.className='card list';p.append(el('h2',{text:'What is switched on'}),fc);
p.append(el('h2',{text:'Addresses'}),card(dl(o.addresses.map((a)=>[a.name,a.value||'Not set']))));
p.append(el('h2',{text:'Numbers'}),card(dl(o.numbers.map((n)=>[n.name,String(n.value)]))));
const L=o.librarian;
p.append(el('h2',{text:'Librarian'}),card(L?dl([['Last report',when(L.at)+' ('+ago(L.at)+')'],['Albums tagged',String(L.tagged)],["Albums it couldn't tag",String(L.skipped)],['Albums Jellyfin re-read',String(L.refreshed)]]):el('p',{class:'label',text:'No report from the librarian since this page was added. It reports only when it tags something.'})));}

// ----- Beets -----
let watching=null,shown=null,enabled=false;
function statusText(s){return s==='queued'?'Waiting for the beets helper':s==='running'?'Running':s==='done'?'Done':'Failed';}
function describe(j){const a=j.args||{};return j.action==='search'?'Search '+a.kind+': '+a.query:j.action==='log'&&a.name==='import'?'Beets import log':j.title;}
async function loadBeets(quiet){let b;try{b=await call('/beets');}catch(e){if(!quiet)fail(e.message);return;}
enabled=b.enabled;const st=$('b-status');st.textContent='';const h=b.helper||{};
if(!b.enabled){st.append(el('p',null,badge('Off')),el('p',{text:"Beets isn't connected to this server yet. Set LIBRARIAN_TOKEN in the server's .env file, restart the server, then set up the beets helper (docs/LIBRARIAN.md, \\"Beets in the browser\\")."}));$('b-tools').hidden=true;return;}
st.append(el('p',null,h.connected?badge('Connected','good'):badge('Not connected','warn')));
if(!h.connected)st.append(el('p',{text:h.lastSeen?'The beets helper last checked in '+ago(h.lastSeen)+'. It may have stopped, or the beets machine is off.':"The beets helper hasn't checked in since the server started. If it isn't set up yet, see docs/LIBRARIAN.md, \\"Beets in the browser\\"."}));
const stats=h.stats||{},t=h.timer||{};
st.append(dl([['Beets',h.beets],['Albums',stats['Albums']],['Songs',stats['Tracks']],['Artists',stats['Artists']],['Total time',stats['Total time']],['Size',stats['Approximate total size']||stats['Total size']],
['Librarian timer',t.active?(t.active==='active'?'On':t.active==='inactive'?'Off':t.active):null],['Last timer run',local(t.last)],['Next timer run',local(t.next)],['Last librarian run',h.lastRun],['Helper',h.agent?'version '+h.agent+(h.host?' on '+h.host:''):null]]));
for(const p of h.problems||[])st.append(el('p',{class:'err',text:p}));
$('b-tools').hidden=false;
const ul=$('b-jobs');const had=document.activeElement&&document.activeElement.dataset?document.activeElement.dataset.job:null;ul.textContent='';
for(const j of b.jobs){const btn=el('button',{class:'jobbtn',type:'button','data-job':String(j.id),text:describe(j)});btn.addEventListener('click',()=>openJob(j.id,true));
ul.append(el('li',null,el('div',{class:'grow'},btn,el('span',{class:'label',text:when(j.createdAt)+' · '+j.requestedBy})),badge(statusText(j.status),j.status==='done'?'good':j.status==='failed'?'bad':'warn')));}
$('b-nojobs').hidden=b.jobs.length>0;$('b-jobcard').hidden=b.jobs.length===0;
if(had){const again=ul.querySelector('[data-job="'+had+'"]');if(again)again.focus();}}
// Output made of "== Title ==" blocks (the tag scan) is shown as sections that open, each with its count.
function sections(text){const lines=text.split('\\n'),intro=[],secs=[];let cur=null;
for(const l of lines){const m=l.match(/^== (.+) ==$/);if(m){cur={title:m[1],body:[],count:null};secs.push(cur);continue;}
if(!cur){intro.push(l);continue;}const c=l.match(/^\\s*\\((\\d+) found\\)\\s*$/);if(c){cur.count=Number(c[1]);cur.closed=true;continue;}
if(cur.closed&&l.trim()){(cur.after=cur.after||[]).push(l);continue;}cur.body.push(l.replace(/^  /,''));}
if(secs.length<2)return null;const tail=[];for(const x of secs){if(x.after)tail.push(...x.after);}
return {intro:[intro.join('\\n').trim(),tail.join(' ').trim()].filter(Boolean).join('\\n\\n'),secs};}
let secsFor='';
function showSections(text){const box=$('b-secs'),intro=$('b-intro'),parsed=text?sections(text):null;
if(!parsed){box.hidden=true;intro.hidden=true;box.textContent='';secsFor='';return false;}
if(secsFor===text)return true;secsFor=text;box.textContent='';intro.textContent=parsed.intro;intro.hidden=!parsed.intro;
for(const x of parsed.secs){const body=x.body.join('\\n').trim(),n=x.count==null?null:x.count;
const sum=el('summary',null,el('span',{class:'grow',text:x.title}),n==null?null:badge(n===0?'None':String(n)+' found',n===0?'good':'warn'));
const d=el('details',{class:'sec'+(n===0?' none':'')},sum);if(body)d.append(el('pre',{tabindex:'0','aria-label':x.title,text:body}));else d.append(el('p',{class:'label',text:'Nothing found.'}));box.append(d);}
box.hidden=false;return true;}
function showJob(j){shown=j.id;const s=$('b-result-s'),out=$('b-out');
const line=describe(j)+' · '+statusText(j.status)+(j.finishedAt?' · '+when(j.finishedAt):'');
if(s.textContent!==line)s.textContent=line;
const text=j.status==='queued'||j.status==='running'?'':(j.output||'').trim()||(j.status==='done'?'Nothing to show: it finished with no output.':'It failed without saying why.');
const split=j.status==='done'&&showSections(text);if(!split)showSections('');out.hidden=!text||split;if(out.textContent!==text)out.textContent=text;}
async function openJob(id,focus){watching=id;try{const j=await call('/beets/jobs/'+id);if(watching!==id)return;showJob(j);if(focus)$('b-result-h').focus();
if(j.status==='queued'||j.status==='running'){setTimeout(()=>{if(watching===id)openJob(id);},1500);}else{watching=null;loadBeets(true);}}
catch(e){if(watching===id){watching=null;fail(e.message);}}}
async function run(action,args,btn){fail('');if(btn)btn.disabled=true;
try{const j=await call('/beets/jobs',{action,args});showJob(j);$('b-result-h').focus();loadBeets(true);openJob(j.id);}catch(e){fail(e.message);}
if(btn)btn.disabled=false;}
$('b-search').addEventListener('submit',(ev)=>{ev.preventDefault();const q=$('b-q').value.trim();if(!q){fail('Type what to search for.');$('b-q').focus();return;}
run('search',{kind:$('b-kind').value,query:q},ev.submitter);});
for(const b of document.querySelectorAll('[data-action]'))b.addEventListener('click',()=>run(b.dataset.action,b.dataset.name?{name:b.dataset.name}:{},b));

// ----- Reports -----
const kinds={song:'Song',episode:'Episode',movie:'Movie'};
function clock(s){const m=Math.floor(s/60),h=Math.floor(m/60);return (h?h+':'+String(m%60).padStart(2,'0'):String(m))+':'+String(s%60).padStart(2,'0');}
// "3 days ago" for a week, then the date (DESIGN.md §3, admin pages).
function recent(iso){const ms=Date.now()-Date.parse(iso);return ms>=0&&ms<7*86400000?ago(iso):when(iso);}
function setCount(n){const c=$('r-count');c.hidden=!n;c.textContent=n?String(n):'';$('t-reports').setAttribute('aria-label',n?'Reports, '+n+' waiting':'Reports');}
function reportRow(r,jf){const it=r.item,open=r.status==='open';
const line=[kinds[it.type]||it.type,it.by,it.detail].filter(Boolean).join(' · ');
const d=r.device||{},os=d.os==='android'?'Android':d.os==='ios'?'iOS':d.os,dev=[d.model,[os,d.osVersion].filter(Boolean).join(' '),d.appVersion?'app '+d.appVersion+(d.build?' ('+d.build+')':''):null].filter(Boolean).join(' · ');
const main=el('div',{class:'grow'},el('h3',{text:it.title}),el('span',{class:'label',text:line}),
el('p',null,el('strong',{text:r.problemLabel}),r.position!=null?' at '+clock(r.position):''),
r.note?el('p',{text:'“'+r.note+'”'}):null,
r.redownload?badge('Asks for a new copy','warn'):null,
el('p',{class:'label',text:'From '+r.from+' · '+recent(r.createdAt)+(dev?' · '+dev:'')+(open?'':' · '+(r.status==='done'?'Fixed':'Dismissed')+' by '+(r.decidedBy||'an admin')+', '+recent(r.decidedAt))}),
jf?el('a',{class:'linkbtn',href:jf+'/web/#/details?id='+encodeURIComponent(it.id),target:'_blank',rel:'noopener noreferrer',text:'Open in Jellyfin','aria-label':'Open '+it.title+' in Jellyfin, opens in a new tab'}):null,
el('div',{class:'err',role:'alert','aria-live':'polite',style:'min-height:0;margin-top:0'}));
const acts=el('div',{class:'acts'});
const btn=(text,status)=>{const b=el('button',{class:'secondary',type:'button',text,'aria-label':text+': '+it.title});b.addEventListener('click',()=>mark(r.id,status,li));acts.append(b);};
if(open){btn('Mark fixed','done');btn('Dismiss','dismissed');}else btn('Open again','open');
const li=el('li',{class:'report'},main,acts);return li;}
async function loadReports(){let d;const st=$('r-status');
try{d=await call('/problems');}catch(e){st.textContent="Couldn't load reports. "+e.message+' ';const b=el('button',{class:'secondary',type:'button',text:'Try again'});b.addEventListener('click',()=>{st.textContent='Loading…';loadReports();});st.append(b);return;}
setCount(d.open.length);const o=$('r-open'),c=$('r-closed');o.textContent='';c.textContent='';
for(const r of d.open)o.append(reportRow(r,d.jellyfinUrl));for(const r of d.closed)c.append(reportRow(r,d.jellyfinUrl));
$('r-open-card').hidden=d.open.length===0;$('r-closed-box').hidden=d.closed.length===0;
$('n-card').hidden=false;$('n-box').hidden=!d.notices;const nt=$('n-text');nt.textContent='';
if(d.notices)nt.append('This server sends a notice when a new report arrives.');else nt.append('Want a notice when a report arrives? Set ',el('code',{text:'REPORT_NOTIFY_URL'})," in the server's .env file (an ntfy topic, or a Discord or Slack webhook address) and restart the server.");
$('r-status').textContent=d.open.length===0?'No reports waiting.':d.open.length===1?'1 report waiting.':d.open.length+' reports waiting.';}
// One row's buttons are off while its change is sent; a failure is said in that row.
async function mark(id,status,li){const bs=li.querySelectorAll('button'),er=li.querySelector('.err');er.textContent='';bs.forEach((b)=>{b.disabled=true;});
try{await call('/problems/'+id,{status});await loadReports();$('r-open-h').focus();}catch(e){er.textContent=e.message;bs.forEach((b)=>{b.disabled=false;});}}
$('n-test').addEventListener('click',async()=>{const b=$('n-test'),r=$('n-result');b.disabled=true;r.className='label';r.textContent='Sending…';
try{await call('/problems/test-notice',{});r.textContent='Sent. Check where your notices arrive.';}catch(e){r.className='err';r.textContent=e.message;}b.disabled=false;});
call('/problems').then((d)=>setCount(d.open.length)).catch(()=>{});

show(location.hash==='#beets'?'beets':location.hash==='#reports'?'reports':'overview');
</script>`;
  return page('Admin', body, script);
}
