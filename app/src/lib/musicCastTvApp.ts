// Music on a TV that runs the TV app, on the phone's side (lib/castMusicRules.ts has the messages; the
// TV's side is tv/lib/castMusic.ts). When a Cast session starts, the phone asks "hello?" on our channel.
// The TV app answers that it is the TV app and takes music; the receiver page answers that it is the
// page; a receiver that answers nothing within HELLO_WAIT_MS is taken for the page (an older one).
//
// For the TV app, musicCast.ts gets `tvAppClient` in place of the Cast media client and the status built
// from the TV's reports in place of Google's media status, and works exactly as it does with the page:
// same window of songs, same top-ups, same following of the TV's song and time.
import { AppState } from 'react-native';
import { create } from 'zustand';
import { onCastChannel, onCastMessage, sendCastMessage } from './cast';
import { readTvMusicState, statusFromTv, type CastSong, type GivenSong, type ToTv } from './castMusicRules';
import type { CastClient, CastQueueItem, CastStatus } from './castTypes';

/** How long the receiver has to say what it is. A TV app that a cast has just started needs a moment. */
const HELLO_WAIT_MS = 5_000;
/** "hello?" is asked again at these moments: the first may reach a TV app that isn't listening yet. */
const HELLO_AGAIN_MS = [700, 1_500, 2_500, 3_800];

interface TvAppState {
  /** What answered on this session: not known yet, the TV app, or the receiver page. */
  kind: 'unknown' | 'tv' | 'page';
  /** `page` because the receiver said so (false: nothing answered in time, so it may be an older TV app). */
  sure: boolean;
  status: CastStatus | null;
  position: number | null;
}
export const useTvApp = create<TvAppState>(() => ({ kind: 'unknown', sure: false, status: null, position: null }));

let given: GivenSong[] = [];
let nextItemId = 1;
let helloTimers: ReturnType<typeof setTimeout>[] = [];
let open = false;
const stopAsking = () => {
  helloTimers.forEach(clearTimeout);
  helloTimers = [];
};

onCastChannel((state) => {
  // The same session's channel reported open again (the Cast SDK picked the session back up): what the
  // TV said, and the queue it was given, still stand.
  if (state === 'open' && open && useTvApp.getState().kind !== 'unknown') return catchUp();
  open = state === 'open';
  stopAsking();
  given = [];
  if (state === 'none') return useTvApp.setState({ kind: 'page', sure: true, status: null, position: null });
  useTvApp.setState({ kind: 'unknown', sure: false, status: null, position: null });
  if (state !== 'open') return;
  const ask = () => void sendCastMessage({ type: 'hello?' });
  ask();
  helloTimers = [
    ...HELLO_AGAIN_MS.map((ms) => setTimeout(ask, ms)),
    setTimeout(() => {
      if (useTvApp.getState().kind === 'unknown') useTvApp.setState({ kind: 'page', sure: false });
    }, HELLO_WAIT_MS),
  ];
});

/**
 * The phone was away (locked, or its connection dropped) and is back on the same session, under a new
 * sender id the TV app hasn't heard from: "hello?" lets it answer this phone again, and it is asked what
 * it is playing now, since its reports meanwhile went nowhere.
 */
function catchUp() {
  if (!open || useTvApp.getState().kind !== 'tv') return;
  void sendCastMessage({ type: 'hello?' });
  void sendCastMessage({ type: 'music.state?' });
}
AppState.addEventListener('change', (st) => {
  if (st === 'active') catchUp();
});

onCastMessage((m) => {
  if (m.type === 'hello') {
    // A late answer to a repeated question changes nothing once the TV has said what it is.
    if (useTvApp.getState().kind !== 'unknown' && useTvApp.getState().sure) return;
    stopAsking();
    useTvApp.setState(m.app === 'tv' && m.music ? { kind: 'tv', sure: true } : { kind: 'page', sure: true });
    return;
  }
  const s = readTvMusicState(m);
  if (!s || useTvApp.getState().kind !== 'tv') return;
  useTvApp.setState({ status: statusFromTv(s, given), position: s.uid ? s.position : null });
});

const post = (m: ToTv): Promise<void> =>
  sendCastMessage({ ...m }).then((ok) => {
    if (!ok) throw new Error('not sent');
  });

const song = (i: CastQueueItem): CastSong | null => {
  const d = i.customData as { uid?: unknown; itemId?: unknown };
  return typeof d.uid === 'string' && typeof d.itemId === 'string' ? { uid: d.uid, id: d.itemId } : null;
};
const give = (items: CastQueueItem[]): { songs: CastSong[]; given: GivenSong[] } => {
  const songs: CastSong[] = [];
  const added: GivenSong[] = [];
  for (const i of items) {
    const s = song(i);
    if (!s) continue;
    songs.push(s);
    added.push({ itemId: nextItemId++, uid: s.uid, customData: i.customData });
  }
  return { songs, given: added };
};

/** The Cast client musicCast.ts drives, for a TV running the TV app. Videos never go through it. */
export const tvAppClient: CastClient = {
  load: () => Promise.reject(new Error('videos use the media client')),
  setTextTrack: () => Promise.resolve(),
  play: () => post({ type: 'music.play' }),
  pause: () => post({ type: 'music.pause' }),
  seek: (seconds) => post({ type: 'music.seek', position: seconds }),
  stop: () => post({ type: 'music.stop' }),
  next: () => post({ type: 'music.next' }),
  previous: () => post({ type: 'music.previous' }),
  loadQueue(q) {
    const g = give(q.items);
    const first = q.items[q.startIndex];
    const index = first ? g.songs.findIndex((s) => s.uid === (first.customData as { uid?: unknown }).uid) : -1;
    if (index < 0) return Promise.reject(new Error('nothing to load'));
    given = g.given;
    // What the TV said about the last queue no longer counts.
    useTvApp.setState({ status: null, position: null });
    return post({ type: 'music.load', items: g.songs, index, position: q.startTime, autoplay: q.autoplay, repeat: q.repeat });
  },
  insertItems(items, beforeItemId) {
    const g = give(items);
    if (!g.songs.length) return Promise.resolve();
    const before = beforeItemId === null ? null : given.find((x) => x.itemId === beforeItemId);
    if (before === undefined) return Promise.reject(new Error('unknown item'));
    const at = before ? given.indexOf(before) : given.length;
    given = [...given.slice(0, at), ...g.given, ...given.slice(at)];
    return post({ type: 'music.insert', items: g.songs, before: before ? before.uid : null });
  },
};
