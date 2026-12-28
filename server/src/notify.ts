// A short notice to whoever runs the server when a problem report arrives (routes/problems.ts).
//
// Optional: nothing is sent unless REPORT_NOTIFY_URL is set. One HTTP POST to that address, in the
// shape the address expects:
//   text     (default) the message as plain text, with Title, Tags and Click headers. This is what ntfy
//            takes (https://docs.ntfy.sh/publish/); other receivers can read the body alone.
//   discord  { content }  (picked on its own for discord.com webhook addresses)
//   slack    { text }     (picked on its own for hooks.slack.com addresses)
//   json     { title, message, url, report } for anything else that wants JSON
// REPORT_NOTIFY_FORMAT overrides the shape; REPORT_NOTIFY_TOKEN is sent as "Authorization: Bearer …"
// (an ntfy access token).
//
// A notice never holds up or fails a report: it is sent after the report is saved, gives up after 5
// seconds, and a failure is only logged (the address is never logged: it can be a secret).
import type { FastifyBaseLogger } from 'fastify';
import { APP_NAME } from './brand.js';
import { config, features } from './config.js';

export type NotifyFormat = 'text' | 'discord' | 'slack' | 'json';

export interface Notice {
  title: string;
  /** Plain text, a few lines. */
  message: string;
  /** Where to read more (the admin pages), when this server knows its own address. */
  url?: string;
  /** Extra fields for the `json` shape. */
  data?: unknown;
}

export function noticeFormat(url: string, set?: string): NotifyFormat {
  const wanted = (set ?? '').trim().toLowerCase();
  if (wanted === 'text' || wanted === 'discord' || wanted === 'slack' || wanted === 'json') return wanted;
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {}
  if (host === 'discord.com' || host === 'discordapp.com' || host.endsWith('.discord.com')) return 'discord';
  if (host === 'hooks.slack.com') return 'slack';
  return 'text';
}

/** Header values must be plain ASCII for Node to send them; ntfy reads the rest from the body. */
const ascii = (s: string) => s.replace(/[^\x20-\x7e]/g, '?');

export function buildNotice(format: NotifyFormat, n: Notice, token?: string): { headers: Record<string, string>; body: string } {
  const auth: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  const withLink = n.url ? `${n.message}\n${n.url}` : n.message;
  if (format === 'discord') {
    // Discord's limit is 2000 characters; "@" can't ping anyone.
    return { headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ content: `**${n.title}**\n${withLink}`.slice(0, 1900), allowed_mentions: { parse: [] } }) };
  }
  if (format === 'slack') return { headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ text: `*${n.title}*\n${withLink}` }) };
  if (format === 'json') {
    return { headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ title: n.title, message: n.message, url: n.url, report: n.data }) };
  }
  return {
    headers: { ...auth, 'content-type': 'text/plain; charset=utf-8', Title: ascii(n.title), Tags: 'warning', ...(n.url ? { Click: ascii(n.url) } : {}) },
    body: n.message,
  };
}

/** Sends one notice. Resolves true when the receiver said yes; never throws. */
export async function sendNotice(n: Notice, log?: FastifyBaseLogger): Promise<boolean> {
  if (!features.reportNotices || !config.reportNotifyUrl) return false;
  const { headers, body } = buildNotice(noticeFormat(config.reportNotifyUrl, config.reportNotifyFormat), n, config.reportNotifyToken);
  try {
    const res = await fetch(config.reportNotifyUrl, { method: 'POST', headers: { 'User-Agent': `${APP_NAME}-server`, ...headers }, body, signal: AbortSignal.timeout(5000) });
    if (!res.ok) log?.warn({ status: res.status }, 'notice: the receiver refused it');
    return res.ok;
  } catch (err) {
    log?.warn({ reason: err instanceof Error ? err.name : 'error' }, 'notice: could not be sent');
    return false;
  }
}

/** The admin pages' Reports tab, when this server knows its own public address. */
export function adminReportsUrl(): string | undefined {
  const base = (config.twuanflixPublicUrl ?? process.env.PUBLIC_URL ?? '').replace(/\/+$/, '');
  return /^https?:\/\//i.test(base) && features.adminPage ? `${base}/admin#reports` : undefined;
}
