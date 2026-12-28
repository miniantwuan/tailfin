// Music cast from the phone, on the TV's side (owner, 2026-12-26: music opens the TV app, with its Now
// Playing screen and buttons, like video does). The phone sends its queue as Jellyfin song ids on the
// app's own Cast channel (lib/castMusicRules.ts); the TV looks the songs up with its own sign-in, plays
// them with its own player and opens Now Playing. From then on the phone's play, pause, seek, next and
// added songs arrive as messages, and the TV tells the phone what its player is doing whenever that
// changes. The remote keeps working: skipping or pausing here shows on the phone; starting other music
// here ends the phone's hold on the queue.
//
// Never seen on a TV (docs/STATUS.md). Does nothing in a build without the receiver (isAvailable() false).
import { useEffect } from 'react';
import { musicYieldsToVideo, readToTv, tvMusicState, type CastSong, type ToTv, type TvMusicState } from '../../lib/castMusicRules';
import { music } from '../../lib/jellyfin';
import { player, toTrack, usePlayer, type Track } from '../../lib/player';
import { radioHold } from '../../lib/radio';
import { addCommandListener, addLoadListener, addMessageListener, isAvailable, sendMessage, takePendingMessages } from './castReceiver';
import { openNowPlaying } from './music';

/** What Now Playing says the queue came from. */
const SOURCE = 'From your phone';
/** How often the position is repeated to the phone while a song plays (seconds). */
const REPEAT_SECONDS = 5;
/** How far the position may drift from what the phone was told before it is told again (a seek). */
const RESYNC_SECONDS = 1.5;

/** How long the player must stay "loading" in the middle of a song before the phone is told. */
const LOADING_AFTER_MS = 600;
let loadingTimer: ReturnType<typeof setTimeout> | undefined;

const norm = (id: string) => id.replace(/-/g, '').toLowerCase();

/** The phone's queue slots and ours, both ways, for the songs the phone gave. Empty: the phone isn't driving. */
let toTv = new Map<string, string>();
let toPhone = new Map<string, string>();
let driven = false;
/** A place to seek to once the first song has loaded (the phone moved over mid-song). */
let pendingSeek: { uid: string; position: number } | null = null;
let sent: (TvMusicState & { at: number }) | null = null;
/** Messages are handled one at a time, in order (a load looks songs up before the next command may act). */
let work: Promise<void> = Promise.resolve();

function release() {
  driven = false;
  clearTimeout(loadingTimer);
  loadingTimer = undefined;
  radioHold.on = false;
  toTv = new Map();
  toPhone = new Map();
  pendingSeek = null;
}

async function tracksFor(items: CastSong[]): Promise<{ song: CastSong; track: Track }[]> {
  const found = await music.songsByIds([...new Set(items.map((i) => i.id))]);
  const byId = new Map(found.map((it) => [norm(it.Id), it]));
  return items.flatMap((song) => {
    const it = byId.get(norm(song.id));
    return it ? [{ song, track: toTrack(it) }] : [];
  });
}

function tell(state: TvMusicState) {
  sent = { ...state, at: Date.now() };
  void sendMessage({ ...state });
}

/** When the last video cast arrived (its load), for musicYieldsToVideo. */
let videoLoadAt: number | null = null;

async function load(m: Extract<ToTv, { type: 'music.load' }>) {
  const musicAt = Date.now();
  let rows: { song: CastSong; track: Track }[];
  try {
    rows = await tracksFor(m.items);
  } catch {
    rows = [];
  }
  const first = m.items[m.index];
  // A video was cast with this queue (the phone connected from its video player): the video is what the
  // person asked for. The queue stays on the phone, which is told the TV isn't playing it.
  if (musicYieldsToVideo({ musicAt, videoAt: videoLoadAt })) {
    console.log('[TailfinCast] music queue dropped: a video was cast with it');
    return tell({ type: 'music.state', uid: null, state: 'idle', idle: 'interrupted', position: 0, duration: 0, repeat: m.repeat });
  }
  const at = rows.findIndex((r) => r.song.uid === first.uid);
  // The song to start with isn't in this TV's library (another account's view of it), or Jellyfin is away.
  if (at < 0) return tell({ type: 'music.state', uid: first.uid, state: 'idle', idle: 'error', position: 0, duration: 0, repeat: m.repeat });
  release();
  // The phone's queue is in charge: this TV's own radio must not add songs the phone doesn't know.
  radioHold.on = true;
  // Not `driven` until the songs below are matched to the phone's: play() tells the player's listeners
  // at once, and a report made then names no song of the phone's, which reads as "other music was
  // started here" and let go of the phone's queue (owner's Shield, 2026-12-26 and 27: the song played on
  // the TV from its start while the phone waited on "Moving to…").
  player.play(
    rows.map((r) => r.track),
    at,
    { source: SOURCE, paused: !m.autoplay },
  );
  const { queue } = usePlayer.getState();
  rows.forEach((r, i) => {
    const mine = queue[i]?.uid;
    if (!mine) return;
    toTv.set(r.song.uid, mine);
    toPhone.set(mine, r.song.uid);
  });
  const want = m.repeat === 'single' ? 'single' : 'none';
  for (let i = 0; i < 3 && usePlayer.getState().repeat !== want; i++) player.cycleRepeat();
  if (m.position > 1) pendingSeek = { uid: first.uid, position: m.position };
  driven = true;
  sent = null;
  openNowPlaying();
  report(usePlayer.getState());
}

async function insert(m: Extract<ToTv, { type: 'music.insert' }>) {
  if (!driven) return;
  let rows: { song: CastSong; track: Track }[];
  try {
    rows = await tracksFor(m.items.filter((s) => !toTv.has(s.uid)));
  } catch {
    return;
  }
  if (!driven || !rows.length) return;
  const before = usePlayer.getState().queue.length;
  player.appendToEnd(rows.map((r) => r.track));
  const added = usePlayer.getState().queue.slice(before);
  rows.forEach((r, i) => {
    const mine = added[i]?.uid;
    if (!mine) return;
    toTv.set(r.song.uid, mine);
    toPhone.set(mine, r.song.uid);
  });
  // Before a song still to come ("Play next" on the phone): move them up from the end, keeping their order.
  const target = m.before ? toTv.get(m.before) : undefined;
  if (!target) return;
  added.forEach((e, k) => {
    const { queue, index } = usePlayer.getState();
    const to = queue.findIndex((q) => q.uid === target);
    const from = queue.findIndex((q) => q.uid === e.uid);
    // `to` is where the target sits now; the songs already moved are before it, so this one lands after them.
    if (to > index && from > to) player.move(from, to);
    void k;
  });
}

function handle(m: ToTv): Promise<void> | void {
  if (m.type === 'music.load') return load(m);
  if (m.type === 'music.insert') return insert(m);
  if (m.type === 'hello?') return;
  // The phone is back after being away: say again what plays here, or that nothing of its does.
  if (m.type === 'music.state?') {
    sent = null;
    if (driven) report(usePlayer.getState(), true);
    else tell({ type: 'music.state', uid: null, state: 'idle', idle: 'interrupted', position: 0, duration: 0, repeat: 'off' });
    return;
  }
  if (!driven) return;
  if (m.type === 'music.play') {
    if (!usePlayer.getState().playing) player.toggle();
  } else if (m.type === 'music.pause') player.pause();
  else if (m.type === 'music.seek') player.seek(m.position);
  else if (m.type === 'music.next') player.next();
  else if (m.type === 'music.previous') player.previous();
  else if (m.type === 'music.stop') {
    player.pause();
    release();
  }
}

function receive(raw: Record<string, unknown>) {
  const m = readToTv(raw);
  if (!m) return;
  work = work.then(() => handle(m)).catch(() => undefined);
}

/** Tells the phone about the player when it has changed, or moved by more than the clock explains. */
function report(s: ReturnType<typeof usePlayer.getState>, settled = false) {
  if (!driven) return;
  const cur = s.queue[s.index];
  const uid = cur ? toPhone.get(cur.uid) : undefined;
  // The first song has loaded: go to where the phone was.
  if (pendingSeek && uid === pendingSeek.uid && s.duration > 0 && !s.buffering) {
    const { position } = pendingSeek;
    pendingSeek = null;
    if (position < s.duration - 1) return player.seek(position);
  }
  const now = tvMusicState({ uid, hasSong: !!cur, playing: s.playing, buffering: s.buffering, position: s.position, duration: s.duration, last: s.index === s.queue.length - 1, repeat: s.repeat });
  const last = sent;
  const age = last ? (Date.now() - last.at) / 1000 : Infinity;
  const expected = last ? last.position + (last.state === 'playing' ? age : 0) : NaN;
  const same = last && last.uid === now.uid && last.state === now.state && last.idle === now.idle && last.repeat === now.repeat && last.duration === now.duration;
  if (same && Math.abs(expected - now.position) < RESYNC_SECONDS && (now.state !== 'playing' || age < REPEAT_SECONDS)) return;
  // The player says "loading" for a moment at every play, pause, skip and seek. Told at once, each one
  // flipped the phone's play button to a spinner and back (owner's iPhone, 2026-12-27), so loading is
  // only reported once it has lasted.
  if (now.state === 'buffering' && last && last.state !== 'buffering' && last.uid === now.uid && !settled) {
    loadingTimer ??= setTimeout(() => {
      loadingTimer = undefined;
      report(usePlayer.getState(), true);
    }, LOADING_AFTER_MS);
    return;
  }
  clearTimeout(loadingTimer);
  loadingTimer = undefined;
  tell(now);
  // Other music was started here with the remote: the phone's queue is no longer what plays.
  if (now.uid === null) release();
}

/**
 * In the root layout. While signed in, music cast from the phone plays here: its queue, its commands, and
 * this player's state going back to it.
 */
export function useCastMusic(ready: boolean, signedIn: boolean) {
  useEffect(() => {
    if (!ready || !signedIn || !isAvailable()) return;
    const messages = addMessageListener(receive);
    // The cast that started the app sent its queue before anything listened.
    void takePendingMessages().then((all) => all.forEach(receive));
    // "This phone" or "Stop casting" on the phone, or another app took the TV: the music stops here.
    const commands = addCommandListener((c) => {
      if (c.type !== 'stop' || !driven) return;
      player.pause();
      release();
    });
    // A video cast arrives while the phone's music plays here: the music gives way, and the phone is told.
    const loads = addLoadListener(() => {
      videoLoadAt = Date.now();
      if (!driven) return;
      player.pause();
      tell({ type: 'music.state', uid: null, state: 'idle', idle: 'interrupted', position: 0, duration: 0, repeat: 'off' });
      release();
    });
    const unsubscribe = usePlayer.subscribe((s) => report(s));
    return () => {
      messages.remove();
      commands.remove();
      loads.remove();
      unsubscribe();
      release();
    };
  }, [ready, signedIn]);
}
