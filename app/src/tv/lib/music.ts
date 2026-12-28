// Music on the TV (Phase 1c): opening music pages, starting playback, and the one-line notice the TV shows
// where the phone shows an Alert. The player, the DJ, mixes and shuffle are the phone's own (lib/player,
// lib/dj, lib/shufflePlay); only the routes differ ("/player" is the video player on the TV).
import { router } from 'expo-router';
import { AccessibilityInfo } from 'react-native';
import { create } from 'zustand';
import { EmptyDjError, NothingLeftError, startDj } from '../../lib/dj';
// Loaded for what it does on its own: radio carries on when a queue reaches its last song.
import '../../lib/radio';
import { music, type Item } from '../../lib/jellyfin';
import { yourMix } from '../../lib/mixes';
import { player, toTrack, type Track } from '../../lib/player';
import { notForMixes } from '../../lib/shuffle';
import { shufflePlay } from '../../lib/shufflePlay';
import { withoutDisliked } from '../../lib/taste';

/** A short message under the page's buttons (couldn't start, nothing to play). Clears itself. */
export const useMusicNotice = create<{ text: string | null }>(() => ({ text: null }));
let noticeTimer: ReturnType<typeof setTimeout> | undefined;
export function notice(text: string) {
  useMusicNotice.setState({ text });
  AccessibilityInfo.announceForAccessibility(text);
  if (noticeTimer) clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => useMusicNotice.setState({ text: null }), 12000);
}
export const clearNotice = () => useMusicNotice.setState({ text: null });

const CONNECTION = "Couldn't start playback. Check your connection to Jellyfin and try again.";

/** Set by the Now Playing screen while it is in front, so a second Select doesn't stack another one. */
export const nowPlayingScreen = { showing: false };
export function openNowPlaying() {
  if (nowPlayingScreen.showing) return;
  nowPlayingScreen.showing = true;
  router.push('/now-playing');
}

/** Opens an album, artist or playlist page. */
export function openMusicItem(item: Pick<Item, 'Id' | 'Type'>) {
  if (item.Type === 'MusicAlbum') router.push({ pathname: '/album/[id]', params: { id: item.Id } });
  else if (item.Type === 'MusicArtist') router.push({ pathname: '/artist/[id]', params: { id: item.Id } });
  else if (item.Type === 'Playlist') router.push({ pathname: '/playlist/[id]', params: { id: item.Id } });
}

/** Plays these songs from `index` and opens Now Playing (a song chosen with the remote: §9 "Music"). */
export function playTracks(tracks: Track[], index: number, source: string) {
  if (!tracks.length) return;
  clearNotice();
  player.play(tracks, index, { source });
  openNowPlaying();
}

/** Shuffles these songs (the phone's smooth shuffle) and opens Now Playing. */
export async function shuffleTracks(tracks: Track[], source: string, key: string, first?: number) {
  if (!tracks.length) return notice('No songs to play here yet.');
  clearNotice();
  try {
    await shufflePlay(tracks, source, key, first);
    openNowPlaying();
  } catch {
    notice(CONNECTION);
  }
}

/** Home's "Shuffle all": the whole library, without interludes, skits, live cuts and anything disliked. */
export async function shuffleAll() {
  try {
    const tracks = await withoutDisliked((await music.shuffleAll()).Items.map(toTrack).filter((t) => !notForMixes(t)));
    if (!tracks.length) return notice('No songs yet. Add some music to your Jellyfin library first.');
    await shuffleTracks(tracks, 'Shuffle all', 'shuffle');
  } catch {
    notice(CONNECTION);
  }
}

/** Home's "Your top songs". */
export async function playTopSongs() {
  try {
    const mix = await yourMix();
    if (!mix.tracks.length) return notice('No songs yet. Add some music to your Jellyfin library first.');
    const first = mix.personalCount ? Math.floor(Math.random() * mix.personalCount) : 0;
    await shuffleTracks(mix.tracks, 'Your top songs', 'top-songs', first);
  } catch {
    notice(CONNECTION);
  }
}

/** The DJ just plays on the TV (§9 "Your music taste": no first-tap step here). */
export async function playDj() {
  clearNotice();
  try {
    if (await startDj({ open: false })) openNowPlaying();
  } catch (err) {
    if (err instanceof NothingLeftError) notice('Nothing left to play. Change your music taste on your phone to bring some back.');
    else if (err instanceof EmptyDjError) notice('Nothing to play yet. Play some music first, and the DJ will learn what you like.');
    else notice("Couldn't start the DJ. Check your connection and try again.");
  }
}
