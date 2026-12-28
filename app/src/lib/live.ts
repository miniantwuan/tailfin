// Is this a live recording? The same rule as tools/lidarr/drop-live-tracks.mjs and server/src/live.ts (keep them in step):
// "live" only counts when it qualifies the title or album: in brackets, after a dash, or "Live Version".
// So "Alive", "Live Wire" or "Live Forever" don't match, but "Live Wire (Live)" does.
const LIVE_RULES = [
  /[([]\s*live\b/i,
  /[([][^)\]]*\blive\s*[)\]]/i,
  /[([][^)\]]*\blive\s+(?:at|in|from|on|version|recording|session|performance)\b/i,
  /\s[-–—]\s*live(?:\s*$|\s*[/,([]|\s+(?:(?:at|in|from|on|version|recording|session|performance)\b|\d))/i,
  /(?:[([]|\s[-–—]\s*)[^)\]]*\b(?:en vivo|ao vivo|en directo)\b/i,
  /\blive\s+(?:version|recording)\b/i,
];

export const isLiveTitle = (title?: string | null) => LIVE_RULES.some((re) => re.test(String(title ?? '')));

/** Album titles also count when they start with "Live at/in/from/on" ("Live in Berlin", "Live at Wembley"). */
const LIVE_ALBUM = /^\s*live\s+(?:at|in|from|on)\b/i;
export const isLiveAlbum = (album?: string | null) => isLiveTitle(album) || LIVE_ALBUM.test(String(album ?? ''));
