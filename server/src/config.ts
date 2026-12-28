function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value.replace(/\/+$/, '');
}

export function optional(name: string): string | undefined {
  const value = process.env[name];
  return value ? value.replace(/\/+$/, '') : undefined;
}

export function optionalNumber(name: string): number | undefined {
  const value = process.env[name];
  if (!value) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number`);
  return n;
}

function httpsOnly(name: string) {
  const value = optional(name);
  if (value && !/^https:\/\//i.test(value)) {
    console.warn(`${name} is ignored: it must start with https:// (requests to it carry each viewer's sign-in).`);
    return undefined;
  }
  return value?.replace(/\/+$/, '');
}

/**
 * The Jellyfin address for TVs (Cast receivers): JELLYFIN_CAST_URL, else JELLYFIN_URL when a TV could reach
 * it too. Loopback and one-word Docker names (http://jellyfin:8096) only work from this machine, so they
 * aren't offered; without a cast address the app casts from its own video/sign-in address as before.
 */
function castUrl(jellyfinUrl: string): string | undefined {
  const set = optional('JELLYFIN_CAST_URL');
  if (set) {
    if (!/^https?:\/\//i.test(set)) {
      console.warn('JELLYFIN_CAST_URL is ignored: it must start with http:// or https://.');
      return undefined;
    }
    return set;
  }
  let host: string;
  try {
    host = new URL(jellyfinUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return undefined;
  }
  const local = host === 'localhost' || host.endsWith('.localhost') || /^127\./.test(host) || host === '::1' || host === '0.0.0.0';
  const oneWord = !host.includes('.') && !host.includes(':');
  return local || oneWord ? undefined : jellyfinUrl;
}

/** How converted video is sent to a Cast device (CAST_VIDEO); undefined leaves the choice to the app. */
export type CastVideo = 'mp4' | 'hls-ts' | 'hls-mp4';
function castVideo(): CastVideo | undefined {
  const value = optional('CAST_VIDEO')?.toLowerCase();
  if (!value) return undefined;
  if (value === 'mp4' || value === 'hls-ts' || value === 'hls-mp4') return value;
  console.warn('CAST_VIDEO is ignored: it must be mp4, hls-ts or hls-mp4.');
  return undefined;
}

/** REPORT_NOTIFY_URL as typed (a trailing slash can be part of a webhook address). Must be http(s). */
function notifyUrl(): string | undefined {
  const value = (process.env.REPORT_NOTIFY_URL ?? '').trim();
  if (!value) return undefined;
  if (!/^https?:\/\//i.test(value)) {
    console.warn('REPORT_NOTIFY_URL is ignored: it must start with http:// or https://.');
    return undefined;
  }
  return value;
}

/**
 * This server's own public address (PUBLIC_URL, also used for invite links), offered to signed-in apps so
 * they can move to it. https only: the app sends each person's sign-in to it. An http PUBLIC_URL still
 * works for invite links (routes/invites.ts reads it directly); it just isn't offered to apps.
 */
function twuanflixPublicUrl(): string | undefined {
  const value = optional('PUBLIC_URL');
  return value && /^https:\/\//i.test(value) ? value : undefined;
}

const jellyfinUrl = required('JELLYFIN_URL');

export const config = {
  port: optionalNumber('PORT') ?? 8787,
  dataDir: optional('DATA_DIR') ?? './data',

  jellyfinUrl,
  // The address TVs on the home network use for Jellyfin when something is cast to them (stream,
  // subtitles, artwork). Optional: defaults to JELLYFIN_URL unless that is localhost or a Docker name.
  // http is fine on the home network. Same Jellyfin server (and base path, if any) as JELLYFIN_URL.
  jellyfinCastUrl: castUrl(jellyfinUrl),
  // How a video Jellyfin has to convert is sent to a Cast device: one MP4 file ("mp4"), or HLS in
  // MPEG-TS ("hls-ts") or fMP4 ("hls-mp4") pieces. Optional: without it the app chooses (HLS for our own
  // Cast receiver, one MP4 file for Google's). Here so it can be changed without a new app build.
  castVideo: castVideo(),
  // Where phones stream movies and TV from, when that differs from the usual Jellyfin address (e.g. a
  // direct hostname that skips Cloudflare, whose terms don't allow video through its tunnel). Optional:
  // without it, video streams from the same address the phone signed in with.
  // Must be https: each video request carries the viewer's Jellyfin token. Same Jellyfin server (and
  // base path, if any) as JELLYFIN_URL.
  jellyfinVideoUrl: httpsOnly('JELLYFIN_VIDEO_URL'),
  // The Jellyfin address phones use from anywhere, e.g. https://myserver.example.com when one address serves
  // Jellyfin and (under /twuanflix) this server. Optional. Told to anyone who asks (GET /api/info), so the
  // app can find Jellyfin from the one address a person types, and to signed-in apps (/api/me) so they can
  // move to it. Must be https: every Jellyfin request carries the viewer's sign-in. Same Jellyfin server
  // (and base path, if any) as JELLYFIN_URL.
  jellyfinPublicUrl: httpsOnly('JELLYFIN_PUBLIC_URL'),
  // This server's public https address (PUBLIC_URL), e.g. https://myserver.example.com/twuanflix. Optional.
  twuanflixPublicUrl: twuanflixPublicUrl(),
  // Jellyfin API key (Dashboard > API Keys). Optional: invites are disabled without it.
  // Admin-level: it can create, change and delete users. Server-side only, never sent to the app.
  jellyfinAdminApiKey: optional('JELLYFIN_ADMIN_API_KEY'),

  // Jellyseerr / Overseerr / Seerr. Optional: video requests are disabled without it.
  seerrUrl: optional('SEERR_URL'),
  seerrApiKey: optional('SEERR_API_KEY'),

  // Lidarr. Optional: music requests are disabled without it.
  lidarrUrl: optional('LIDARR_URL'),
  lidarrApiKey: optional('LIDARR_API_KEY'),
  // If these are left out, the first root folder / profile in Lidarr is used.
  lidarrRootFolder: optional('LIDARR_ROOT_FOLDER'),
  lidarrQualityProfileId: optionalNumber('LIDARR_QUALITY_PROFILE_ID'),
  lidarrMetadataProfileId: optionalNumber('LIDARR_METADATA_PROFILE_ID'),

  // When true, music requests from non-admins skip the approval queue.
  musicAutoApprove: process.env.MUSIC_AUTO_APPROVE === 'true',

  // Automatic error reports and "Send feedback" from the app, filed as GitHub issues. Optional.
  // A fine-grained token on this one repository with "Issues: read and write" (error reports), plus
  // "Contents: read and write" for feedback (screenshots on their own branch, cards on BOARD.md).
  githubToken: optional('GITHUB_TOKEN'),
  githubRepo: optional('GITHUB_REPO'), // e.g. miniantwuan/twuanflix
  // A notice to the person who runs the server when a problem report arrives (notify.ts). Optional.
  reportNotifyUrl: notifyUrl(),
  reportNotifyToken: process.env.REPORT_NOTIFY_TOKEN || undefined,
  reportNotifyFormat: process.env.REPORT_NOTIFY_FORMAT || undefined,
  githubApiUrl: optional('GITHUB_API_URL') ?? 'https://api.github.com',

  // Last.fm, for "similar artists" in daily mixes and Discover. Optional: without it, mixes use genres.
  // Free key: last.fm/api/account/create
  lastfmApiKey: optional('LASTFM_API_KEY'),
  lastfmUrl: optional('LASTFM_URL') ?? 'https://ws.audioscrobbler.com/2.0',

  // The librarian (beets LXC) reports newly tagged albums with this shared secret. Optional.
  // A long random value, the same in the beets LXC's /data/librarian/env.
  librarianToken: optional('LIBRARIAN_TOKEN'),
  // Where Jellyfin sees the music folder the librarian reports on (both use /music on the owner's setup).
  librarianJellyfinRoot: optional('LIBRARIAN_JELLYFIN_ROOT') ?? '/music',

  // The admin pages in the browser (/admin): sign-in with a Jellyfin admin account. On unless ADMIN_PAGE
  // is "off" (or "false"/"0"); with it off the paths don't exist.
  adminPage: !/^(off|false|0)$/i.test((process.env.ADMIN_PAGE ?? '').trim()),

  // Full-quality iPhone downloads: ffmpeg repackages a file the phone can't play as it is (mostly MKV)
  // into an MP4, copying the video and every audio track it can (see remuxPlan.ts). Off unless ffmpeg
  // runs and REMUX_PUBLIC_URL is set.
  ffmpegPath: process.env.FFMPEG_PATH || 'ffmpeg',
  // Where phones fetch the finished file: this server's /dl path through a direct https address
  // (not Cloudflare), e.g. https://myserver.example.com/dl. Must be https: the URL carries the viewer's sign-in.
  remuxPublicUrl: httpsOnly('REMUX_PUBLIC_URL'),
  // Working folder for the files (each one is about as big as the film). Default: DATA_DIR/remux.
  remuxDir: optional('REMUX_DIR'),
  // ffmpeg jobs at once; the rest wait their turn.
  remuxMaxJobs: Math.max(1, Math.floor(optionalNumber('REMUX_MAX_JOBS') ?? 2)),
  // Files not fetched and released by the phone are deleted this long after they're ready.
  remuxKeepHours: optionalNumber('REMUX_KEEP_HOURS') ?? 48,
  // Free space kept on the disk on top of each file's expected size; a job that would eat into it fails as "busy".
  remuxReserveGb: optionalNumber('REMUX_RESERVE_GB') ?? 2,
};

export const features = {
  videoRequests: Boolean(config.seerrUrl && config.seerrApiKey),
  musicRequests: Boolean(config.lidarrUrl && config.lidarrApiKey),
  errorReports: Boolean(config.githubToken && config.githubRepo),
  // Settings › Send feedback: a GitHub issue plus a card on BOARD.md. Same GitHub settings.
  feedback: Boolean(config.githubToken && config.githubRepo),
  // Report a problem on a song, episode or movie: kept in this server's own database, so always on.
  problemReports: true,
  // A notice when a problem report arrives. Needs an address to send it to.
  reportNotices: Boolean(config.reportNotifyUrl),
  // Similar artists: Last.fm (with a Pro key) or ListenBrainz (free, no key), so always on.
  similarArtists: true,
  // Invite links that create Jellyfin accounts. Needs the Jellyfin admin API key.
  invites: Boolean(config.jellyfinAdminApiKey),
  // New downloads tagged by beets, then a Jellyfin rescan. Needs the shared secret and the admin key.
  librarian: Boolean(config.librarianToken && config.librarianToken.length >= 32 && config.jellyfinAdminApiKey),
  // Song sound measurements from the beets LXC (same shared secret; no Jellyfin admin key needed).
  soundAnalysis: Boolean(config.librarianToken && config.librarianToken.length >= 32),
  // Beets from the admin pages: the beets helper (tools/beets/agent.py) collects jobs with the same shared secret.
  beetsHelper: Boolean(config.librarianToken && config.librarianToken.length >= 32),
  // The admin pages in the browser (/admin).
  adminPage: config.adminPage,
  // Repackaged (remuxed) video downloads. Set at start-up once ffmpeg has been checked (remux.ts initRemux).
  remux: false,
};
