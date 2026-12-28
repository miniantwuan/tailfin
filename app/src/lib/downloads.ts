// Downloaded songs: saved in the app's own storage so they play with no connection (DESIGN.md §2).
//
// - On phones, files live in <documents>/downloads/<song id>.<ext>; the list of what's downloaded (with each
//   song's details, so it can be shown and played offline) is a small JSON file next to them.
// - Two songs download at a time. A song that fails is left out and counted; tapping Download again
//   retries only what's missing.
// - The player asks `localUri(id)` first and plays the file when there is one.
import { Alert, Platform } from 'react-native';
import { create } from 'zustand';
import { canDownload, downloadTargets, downloadUrl, type DownloadTarget } from './jellyfin';
import { useQuery } from '@tanstack/react-query';
import type { Track } from './player';
import { useSettings } from './settings';
import { excludeFromBackup } from './files';

/**
 * On phones, songs are saved as files. The web build is only the UI preview: there "downloads" are kept
 * in the browser's memory for the session, so the whole flow can be checked against the fixture server.
 */
export const downloadsSupported = true;

export interface DownloadedSong {
  track: Track;
  /** File name inside the downloads folder. */
  file: string;
  bytes: number;
  at: string;
}

interface Progress {
  done: number;
  total: number;
  failed: number;
}

interface DownloadsState {
  songs: Record<string, DownloadedSong>;
  /** Per album/playlist (or song) being downloaded right now, by the key the screen passes. */
  progress: Record<string, Progress>;
  /** Songs that failed last time, by group key (cleared on the next try). */
  failed: Record<string, number>;
  loaded: boolean;
}

export const useDownloads = create<DownloadsState>(() => ({ songs: {}, progress: {}, failed: {}, loaded: false }));

// ---- Storage: files on the phone, memory in the web preview ----

interface Store {
  exists(name: string): boolean;
  uri(name: string): string | undefined;
  remove(name: string): void;
  /** Downloads to `name`; resolves to the size in bytes (0 = failed, nothing kept). */
  download(url: string, name: string): Promise<number>;
  readIndex(): Promise<Record<string, DownloadedSong> | null>;
  writeIndex(json: string): void;
}

type FS = typeof import('expo-file-system');
function nativeStore(): Store {
  // Loaded lazily so the web build never touches expo-file-system.
  const fs = require('expo-file-system') as FS;
  let excluded = false;
  const folder = () => {
    const dir = new fs.Directory(fs.Paths.document, 'downloads');
    if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
    // Kept out of iCloud backup (DECISIONS.md 2026-11-29); once per app run, and again for each new file below.
    if (!excluded) {
      excluded = true;
      void excludeFromBackup(dir.uri);
    }
    return dir;
  };
  const file = (name: string) => new fs.File(folder(), name);
  return {
    exists: (name) => file(name).exists,
    uri: (name) => file(name).uri,
    remove: (name) => {
      const f = file(name);
      if (f.exists) f.delete();
    },
    download: async (url, name) => {
      const target = file(name);
      try {
        const done = await fs.File.downloadFileAsync(url, target, { idempotent: true });
        const bytes = done.size ?? 0;
        if (!bytes) done.delete();
        else await excludeFromBackup(done.uri);
        return bytes;
      } catch (err) {
        if (target.exists) target.delete(); // Android can leave a partial file
        throw err;
      }
    },
    readIndex: async () => {
      const f = file('index.json');
      return f.exists ? JSON.parse(await f.text()) : null;
    },
    writeIndex: (json) => {
      const f = file('index.json');
      if (!f.exists) f.create();
      f.writeSync(json);
    },
  };
}

function previewStore(): Store {
  const files = new Map<string, { url: string; bytes: number }>();
  return {
    exists: (name) => files.has(name),
    uri: (name) => files.get(name)?.url,
    remove: (name) => {
      const f = files.get(name);
      if (f) URL.revokeObjectURL(f.url);
      files.delete(name);
    },
    download: async (url, name) => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      if (!blob.size) return 0;
      files.set(name, { url: URL.createObjectURL(blob), bytes: blob.size });
      return blob.size;
    },
    readIndex: async () => null,
    writeIndex: () => undefined,
  };
}

let storeInstance: Store | undefined;
const store = () => (storeInstance ??= Platform.OS === 'web' ? previewStore() : nativeStore());

function saveIndex() {
  try {
    store().writeIndex(JSON.stringify(useDownloads.getState().songs));
  } catch (err) {
    console.warn('Downloads: could not save the list', err);
  }
}

/** Reads the list at startup and drops entries whose file has gone (e.g. the phone cleared space). */
export async function loadDownloads() {
  try {
    const saved = (await store().readIndex()) ?? {};
    const songs: Record<string, DownloadedSong> = {};
    for (const [id, s] of Object.entries(saved)) if (store().exists(s.file)) songs[id] = s;
    useDownloads.setState({ songs, loaded: true });
    if (Object.keys(songs).length !== Object.keys(saved).length) saveIndex();
  } catch (err) {
    console.warn('Downloads: could not read the list', err);
    useDownloads.setState({ loaded: true });
  }
}

// ---- Queries ----

export const isDownloaded = (id: string) => Boolean(useDownloads.getState().songs[id]);

/** The song's file on the phone, if downloaded. */
export function localUri(id: string): string | undefined {
  const s = useDownloads.getState().songs[id];
  return s ? store().uri(s.file) : undefined;
}

/** How many of these songs are on the phone. */
export const countDownloaded = (songs: Record<string, DownloadedSong>, ids: string[]) => ids.filter((id) => songs[id]).length;

export const totalBytes = (songs: Record<string, DownloadedSong>) => Object.values(songs).reduce((n, s) => n + (s.bytes || 0), 0);

export function formatBytes(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

// ---- Downloading ----

const CONCURRENT = 2;

/** Whether this Jellyfin account may download ("Allow media downloading" in its Jellyfin profile). */
export const useCanDownload = () =>
  useQuery({ queryKey: ['canDownload'], queryFn: canDownload, staleTime: Infinity }).data === true;

async function saveTo(track: Track, target: DownloadTarget): Promise<boolean> {
  const name = `${track.id}.${target.extension}`;
  try {
    const bytes = await store().download(target.url, name);
    if (!bytes) return false;
    useDownloads.setState((st) => ({ songs: { ...st.songs, [track.id]: { track, file: name, bytes, at: new Date().toISOString() } } }));
    return true;
  } catch (err) {
    console.warn('Downloads: failed', track.name, err);
    return false;
  }
}

/** One song: the original (if chosen and allowed), else an MP3 at the chosen quality. */
async function downloadOne(track: Track, target: DownloadTarget | undefined, quality: number): Promise<boolean> {
  if (target && (await saveTo(track, target))) return true;
  // The original was refused (not a plain file, or downloads limited) or failed: try an MP3 instead.
  if (target && !target.transcoded) return saveTo(track, downloadUrl(track.id, quality, undefined, { forceTranscode: true }));
  if (!target) return saveTo(track, downloadUrl(track.id, quality));
  return false;
}

/**
 * Downloads the songs that aren't on the phone yet, two at a time, reporting progress under `key`
 * (e.g. "album:<id>"). Saves the list as it goes, so an interrupted download keeps what finished.
 */
export async function downloadTracks(tracks: Track[], key: string): Promise<{ done: number; failed: number }> {
  if (useDownloads.getState().progress[key]) return { done: 0, failed: 0 };
  const seen = new Set<string>();
  const todo = tracks.filter((t) => !isDownloaded(t.id) && !seen.has(t.id) && seen.add(t.id));
  const setProgress = (p: Progress | undefined) =>
    useDownloads.setState((st) => {
      const progress = { ...st.progress };
      if (p) progress[key] = p;
      else delete progress[key];
      return { progress };
    });
  const failedNow = { ...useDownloads.getState().failed };
  delete failedNow[key];
  useDownloads.setState({ failed: failedNow });
  if (!todo.length) return { done: 0, failed: 0 };

  const p: Progress = { done: 0, total: todo.length, failed: 0 };
  setProgress({ ...p });
  // Ask Jellyfin once for every song's file details (format, size), then download.
  const quality = useSettings.getState().downloadBitrate;
  let targets = new Map<string, DownloadTarget>();
  try {
    targets = new Map((await downloadTargets(todo.map((t) => t.id), quality)).map((d) => [d.itemId, d]));
  } catch {
    // Offline or Jellyfin unreachable: each song falls back to the plain MP3 link (and fails if offline).
  }
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const t = todo[next++];
      const ok = await downloadOne(t, targets.get(t.id), quality);
      if (ok) {
        p.done++;
        saveIndex();
      } else p.failed++;
      setProgress({ ...p });
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENT, todo.length) }, worker));
  setProgress(undefined);
  if (p.failed) useDownloads.setState((st) => ({ failed: { ...st.failed, [key]: p.failed } }));
  return { done: p.done, failed: p.failed };
}

/** The Alert shown when songs couldn't be downloaded (DESIGN.md §2). */
export function downloadFailedAlert(failed: number) {
  Alert.alert(`Couldn't download ${failed} ${failed === 1 ? 'song' : 'songs'}`, 'Check your connection and tap Download again.');
}

export function removeDownloads(ids: string[]) {
  const songs = { ...useDownloads.getState().songs };
  for (const id of ids) {
    const s = songs[id];
    if (!s) continue;
    try {
      store().remove(s.file);
    } catch (err) {
      console.warn('Downloads: could not delete', s.file, err);
    }
    delete songs[id];
  }
  useDownloads.setState({ songs });
  saveIndex();
}

export const removeAllDownloads = () => removeDownloads(Object.keys(useDownloads.getState().songs));
