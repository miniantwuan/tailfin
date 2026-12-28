export const colors = {
  bg: '#0B0B0F',
  surface: '#16161D',
  surfaceRaised: '#1F1F29',
  border: '#2A2A36',
  text: '#F4F4F7',
  textDim: '#A0A0B0',
  textFaint: '#6B6B7B',
  accent: '#8B7CFF',
  accentText: '#0B0B0F',
  success: '#4ADE80',
  warning: '#FBBF24',
  danger: '#F87171',
  // Now Playing: dims the blurred artwork behind the player, and lifts controls off it.
  scrim: 'rgba(11,11,15,0.65)',
  shadow: '#000000',
  // In-progress request statuses (Requested, Downloading…): informative, never the action accent.
  info: '#7DB3FF',
  onArtwork: 'rgba(255,255,255,0.08)',
  // Behind video: true black, so letterboxing disappears on OLED phones.
  black: '#000000',
  // Over the whole picture while the video controls show, so they read over bright scenes.
  videoDim: 'rgba(0,0,0,0.5)',
  // Under the casting view's artwork (then videoDim on top): keeps white text readable over any art.
  castDim: 'rgba(0,0,0,0.4)',
};

/**
 * Brand art only (the app icon and the DJ picture), drawn into the art files; never used for UI
 * (DESIGN.md §1). `purple` is the app icon's purple and deliberately not `accent`.
 */
export const brand = { purple: '#6A55F5', green: '#7CE38B' };

export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 };
export const radius = { sm: 6, md: 10, lg: 16, pill: 999 };
/**
 * Wide screens (iPad, tablets, DESIGN.md §3 "Wide screens"): forms and one-column lists keep to a column
 * this wide, centred, instead of stretching fields and buttons across the screen. Phones are narrower, so
 * nothing changes there. Grids and sideways rows of tiles use the full width.
 */
export const readableWidth = 640;
export const readableColumn = { width: '100%', maxWidth: readableWidth, alignSelf: 'center' } as const;

/** Minimum tap sizes (DESIGN.md §3): any tappable thing, and buttons with a label. */
export const touch = { min: 44, button: 46, row: 48 };

export const type = {
  title: { fontSize: 28, fontWeight: '800' as const, color: colors.text },
  heading: { fontSize: 20, fontWeight: '700' as const, color: colors.text },
  body: { fontSize: 15, color: colors.text },
  // The title line of every list row (songs, Search, Requests, Library lists, the mini player).
  rowTitle: { fontSize: 15, fontWeight: '600' as const, color: colors.text },
  label: { fontSize: 13, color: colors.textDim },
  small: { fontSize: 12, color: colors.textFaint },
};

// ---------- TV (DESIGN.md §9 "TV (10-foot)"); the phone tokens above are unchanged ----------
/** Everything readable or focusable sits inside this margin (dp, on the 960×540 TV canvas). */
export const tvSafe = { horizontal: 48, vertical: 27 };

/** TV type: nothing below 14 dp; `textFaint` and `small` aren't used on TV. */
export const tvType = {
  title: { fontSize: 32, fontWeight: '800' as const, color: colors.text },
  heading: { fontSize: 22, fontWeight: '700' as const, color: colors.text },
  body: { fontSize: 16, color: colors.text },
  rowTitle: { fontSize: 16, fontWeight: '600' as const, color: colors.text },
  label: { fontSize: 14, color: colors.textDim },
  // Allowed exceptions (§9): the Quick Connect code and subtitles the app draws.
  code: { fontSize: 48, fontWeight: '800' as const, color: colors.text, letterSpacing: 12 },
  subtitle: { fontSize: 26, fontWeight: '600' as const, color: colors.text },
};

/** The one focus look: a `text` ring with a `bg` gap inside it; tiles also grow. */
export const focus = { ring: 3, gap: 2, scale: 1.06, ms: 150 };
