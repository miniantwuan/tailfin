// Your music taste on the phone (DESIGN.md "Your music taste and the DJ", "Dislike shortcuts"): the
// More / Normal / Less / Dislike choices, saved on the Twuanflix server per person. One place for every
// shortcut (artist page, song menus, Now Playing), so the Toast, Undo, the "Couldn't save that" Alert,
// the skip and the favorite / dislike exclusivity behave the same everywhere.
import { useQuery } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { AccessibilityInfo, Alert } from 'react-native';
import { create } from 'zustand';
import { DJ_SOURCE } from './dj';
import { saveFavorite } from './favorites';
import { player, usePlayer, type Track } from './player';
import { queryClient } from './queryClient';
import { hideToastAbout, showToast } from './toast';
import { applyTaste, nameKey, normId } from './tasteFilter';
import { twuanflix, twuanflixConfigured, type Mix, type TasteChange, type TasteChoice, type TasteFilter } from './twuanflix';

export { normId };

export const TASTE_KEY = ['taste', 'page'];
export const TASTE_FILTER_KEY = ['taste', 'filter'];
const ARTIST_CHOICE_KEY = ['taste', 'artist'];


export const GONE = {
  song: "This song won't play in your DJ, mixes, radio or shuffles anymore.",
  artist: "This artist won't play in your DJ, mixes, radio or shuffles anymore.",
  family: "This genre won't play in your DJ, mixes, radio or shuffles anymore.",
} as const;

export const saveFailed = () => Alert.alert("Couldn't save that", 'Check your connection and try again.');

/**
 * Changes made on this phone, shown at once everywhere (before the server's lists refresh): songs by id,
 * artists by id and by name.
 */
export const useTasteLocal = create<{ songs: Record<string, TasteChoice>; artists: Record<string, TasteChoice>; version: number }>(() => ({
  songs: {},
  artists: {},
  /** Goes up with every saved change: Home refetches Made for you when it comes back to the front after one. */
  version: 0,
}));

/** A taste change was saved (also Start over). */
export const noteTasteChanged = () => useTasteLocal.setState((s) => ({ version: s.version + 1 }));

/** What a Toast about this change is about: undoing it any other way closes that Toast. */
export function toastSubject(change: TasteChange | { kind: 'artist'; name: string } | { kind: 'family'; key: string } | { kind: 'song'; id: string }): string {
  if (change.kind === 'song') return `song:${normId(change.id)}`;
  if (change.kind === 'family') return `family:${change.key}`;
  return `artist:${nameKey(change.name ?? ('id' in change && change.id ? change.id : ''))}`;
}

function noteLocal(change: TasteChange) {
  useTasteLocal.setState((s) => {
    if (change.kind === 'song') return { songs: { ...s.songs, [normId(change.id)]: change.value } };
    if (change.kind === 'artist') {
      const artists = { ...s.artists };
      if (change.id) artists[normId(change.id)] = change.value;
      if (change.name) artists[`name:${nameKey(change.name)}`] = change.value;
      return { artists };
    }
    return s;
  });
}

/** Saves one choice. Local first (so every screen follows at once), undone if the server refuses. */
export async function saveChoice(change: TasteChange, before?: TasteChoice) {
  noteLocal(change);
  try {
    const saved = await twuanflix.setTaste(change);
    // A combined credit ("2Pac / Above The Law") is saved under its main known artist: note the stored one too,
    // so every screen shows what the server kept (the lists refetch below as well).
    const stored = saved?.choice;
    if (change.kind === 'artist' && stored && stored.kind === 'artist' && stored.name && nameKey(stored.name) !== nameKey(change.name ?? '')) {
      noteLocal({ kind: 'artist', id: stored.id, name: stored.name, value: change.value });
    }
  } catch (err) {
    if (before !== undefined) noteLocal({ ...change, value: before } as TasteChange);
    throw err;
  }
  // Taken back some other way than the Toast's Undo (thumbs-down again, a chip moved back, Left out's Undo):
  // a Toast about it closes (DESIGN.md "Toast").
  if (change.value !== 'dislike') hideToastAbout(toastSubject(change));
  noteTasteChanged();
  // The server cleared this person's cached mixes: Home's row picks up the new ones when it's back in front.
  void queryClient.invalidateQueries({ queryKey: ['mixes'], refetchType: 'none' });
  void queryClient.invalidateQueries({ queryKey: ['taste'] });
}

// ---------- Reading choices ----------

/** What Shuffle all and the app's radio leave out; refreshed after every change. Null without a server. */
export function useTasteFilter() {
  return useQuery({ queryKey: TASTE_FILTER_KEY, queryFn: twuanflix.tasteFilter, enabled: twuanflixConfigured(), staleTime: 5 * 60_000, retry: 1 });
}

/** A song's own choice from the filter's lists (Dislike, Less, else Normal). */
function songChoiceIn(filter: TasteFilter | undefined, id: string): TasteChoice {
  const n = normId(id);
  if (filter?.songIds.some((x) => normId(x) === n)) return 'dislike';
  if (filter?.less?.songIds.some((x) => normId(x) === n)) return 'less';
  return 'normal';
}

/** This song's own choice (not its artist's): Dislike, Less or Normal. A change made on this phone wins. */
export function useSongChoice(id: string | undefined): TasteChoice {
  const local = useTasteLocal((s) => (id ? s.songs[normId(id)] : undefined));
  const filter = useTasteFilter();
  if (!id) return 'normal';
  return local ?? songChoiceIn(filter.data, id);
}

/** Whether this song is disliked (its own Dislike, not its artist's). */
export function useSongDisliked(id: string | undefined): boolean {
  return useSongChoice(id) === 'dislike';
}

function songChoiceNow(id: string): TasteChoice {
  return useTasteLocal.getState().songs[normId(id)] ?? songChoiceIn(queryClient.getQueryData<TasteFilter>(TASTE_FILTER_KEY), id);
}

export function songDislikedNow(id: string): boolean {
  return songChoiceNow(id) === 'dislike';
}

/**
 * An artist's own choice (not their family's) and their family, looked up by name in the library list.
 * A change made on this phone wins until the list refreshes.
 */
export function useArtistChoice(artist: { id?: string; name?: string } | undefined): { choice: TasteChoice; family?: string; loading: boolean } {
  const local = useTasteLocal((s) => (artist?.id && s.artists[normId(artist.id)]) || (artist?.name && s.artists[`name:${nameKey(artist.name)}`]) || undefined);
  const q = useQuery({
    queryKey: [...ARTIST_CHOICE_KEY, artist?.id ?? artist?.name],
    queryFn: async () => {
      const list = (await twuanflix.tasteArtists(artist!.name!)).sections.flatMap((x) => x.artists);
      const hit =
        list.find((a) => artist!.id && normId(a.id) === normId(artist!.id)) ?? list.find((a) => nameKey(a.name) === nameKey(artist!.name!));
      return { choice: hit?.choice ?? ('normal' as TasteChoice), family: hit?.family?.name };
    },
    enabled: Boolean(artist?.name) && twuanflixConfigured(),
    staleTime: 60_000,
  });
  return { choice: local ?? q.data?.choice ?? 'normal', family: q.data?.family, loading: !local && q.isLoading };
}

// ---------- Skipping ----------

/** Playing from the DJ, a mix, radio or Shuffle all: a Dislike of what's playing also skips it. */
export function playingFromAutoSource(): boolean {
  const source = usePlayer.getState().source;
  if (!source) return false;
  if (source === DJ_SOURCE || source === 'Shuffle all' || source.startsWith('Radio: ') || source.endsWith(' radio')) return true;
  const mixes = queryClient.getQueryData<{ mixes: Mix[] }>(['mixes'])?.mixes ?? [];
  return mixes.some((m) => m.title === source);
}

function skipIfPlaying(match: (t: Track) => boolean) {
  const st = usePlayer.getState();
  const current = st.queue[st.index];
  if (current && match(current) && playingFromAutoSource()) player.next();
}

// ---------- Shortcuts ----------

/**
 * Dislike a song (thumbs-down, any "Dislike song"). Skips it first when it's playing from the DJ, a mix,
 * radio or Shuffle all; removes its favorite; shows the Toast once saved. Undo takes both back.
 */
export async function dislikeSong(t: Pick<Track, 'id' | 'name' | 'isFavorite'>, opts: { skip?: boolean } = {}) {
  if (opts.skip) skipIfPlaying((c) => c.id === t.id);
  // Undo puts back whatever was set before (Less or Normal).
  const before = songChoiceNow(t.id) === 'less' ? 'less' : 'normal';
  try {
    await saveChoice({ kind: 'song', id: t.id, value: 'dislike' }, before);
  } catch {
    saveFailed();
    return false;
  }
  // A song is never both favorited and disliked (DESIGN.md "Dislike shortcuts").
  const wasFavorite = Boolean(t.isFavorite);
  if (wasFavorite) await saveFavorite(queryClient, t.id, false).catch(() => undefined);
  showToast(GONE.song, {
    name: t.name,
    run: async () => {
      try {
        await saveChoice({ kind: 'song', id: t.id, value: before }, 'dislike');
        // Only the Toast's own Undo also puts back the favorite the Dislike removed.
        if (wasFavorite) await saveFavorite(queryClient, t.id, true).catch(() => undefined);
      } catch (err) {
        saveFailed();
        throw err;
      }
    },
  }, toastSubject({ kind: 'song', id: t.id }));
  return true;
}

/**
 * "Play less of this song" from a song menu (DESIGN.md "Dislike shortcuts"): on, a success haptic and
 * "You'll hear less of this song"; tapping it again goes back to Normal. No Toast: nothing is left out.
 */
export async function setSongLess(t: Pick<Track, 'id' | 'name'>, on: boolean) {
  const before = songChoiceNow(t.id);
  try {
    await saveChoice({ kind: 'song', id: t.id, value: on ? 'less' : 'normal' }, before);
  } catch {
    saveFailed();
    return;
  }
  if (on) Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
  AccessibilityInfo.announceForAccessibility(on ? "You'll hear less of this song" : 'Back to normal');
}

/** Tapping the thumbs-down again, or "Undo dislike song": back to Normal. */
export async function undislikeSong(t: Pick<Track, 'id' | 'name'>) {
  try {
    await saveChoice({ kind: 'song', id: t.id, value: 'normal' }, 'dislike');
    AccessibilityInfo.announceForAccessibility(`${t.name} is back`);
  } catch {
    saveFailed();
  }
}

/**
 * An artist's choice from a shortcut (artist page sheet, Now Playing's "Dislike artist"). Tapping the set
 * one again passes `normal`. `skip`: from Now Playing, a Dislike also skips a song by them.
 */
export async function setArtistChoice(a: { id?: string; name: string }, value: TasteChoice, before: TasteChoice, opts: { skip?: boolean } = {}) {
  if (value === 'dislike' && opts.skip) skipIfPlaying((c) => (a.id && c.artistId ? normId(c.artistId) === normId(a.id) : nameKey(c.artist.split(', ')[0]) === nameKey(a.name)));
  try {
    await saveChoice({ kind: 'artist', id: a.id, name: a.name, value }, before);
  } catch {
    saveFailed();
    return;
  }
  if (value === 'dislike') {
    showToast(GONE.artist, {
      name: a.name,
      run: async () => {
        try {
          await saveChoice({ kind: 'artist', id: a.id, name: a.name, value: before }, 'dislike');
        } catch (err) {
          saveFailed();
          throw err;
        }
      },
    }, toastSubject({ kind: 'artist', name: a.name }));
  } else if (value === 'more' || value === 'less') {
    // Less shows no Toast: nothing is left out (DESIGN.md "Dislike shortcuts").
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
    AccessibilityInfo.announceForAccessibility(`You'll hear ${value} of ${a.name}`);
  } else {
    AccessibilityInfo.announceForAccessibility(before === 'dislike' ? `${a.name} is back` : 'Back to normal');
  }
}

/** Favoriting a disliked song takes the Dislike away (favorites.ts calls this once the favorite is saved). */
export function clearDislikeForFavorite(id: string) {
  if (!twuanflixConfigured() || !songDislikedNow(id)) return;
  AccessibilityInfo.announceForAccessibility('Favorited, no longer disliked');
  saveChoice({ kind: 'song', id, value: 'normal' }, 'dislike').catch(() => undefined);
}

// ---------- Filtering what the app picks itself (Shuffle all, radio, Your top songs) ----------

/** The filter now (cached a minute), or null without a server or when it can't be fetched (nothing is left out then). */
export async function tasteFilterNow(): Promise<TasteFilter | null> {
  if (!twuanflixConfigured()) return null;
  try {
    return await queryClient.fetchQuery({ queryKey: TASTE_FILTER_KEY, queryFn: twuanflix.tasteFilter, staleTime: 60_000 });
  } catch {
    return null;
  }
}

/**
 * Drops disliked songs and songs whose main artist (the first of Artists, by id or name) is left out, and
 * keeps Less songs and artists only about half the time (the filter's `lessKeep`; DESIGN.md "What the four
 * choices mean"). `keepFirst`: the song the person picked (a radio's seed) always stays; `keepArtistId`:
 * so does the seed artist.
 */
export async function withoutDisliked(tracks: Track[], keepFirst = false, keepArtistId?: string): Promise<Track[]> {
  const f = await tasteFilterNow();
  const local = useTasteLocal.getState();
  if (!f && !Object.keys(local.songs).length && !Object.keys(local.artists).length) return tracks;
  // A radio started from a disliked artist's own page keeps that artist (DESIGN.md "Your music taste").
  const seedArtist = keepArtistId ? normId(keepArtistId) : undefined;
  return applyTaste(tracks, f, local, {
    always: (t, i) => (keepFirst && i === 0) || Boolean(seedArtist && t.artistId && normId(t.artistId) === seedArtist),
  });
}
