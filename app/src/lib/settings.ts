import { create } from 'zustand';
import { loadJson, saveJson } from './storage';

/** Max streaming bitrate in bits/sec. Anything above is transcoded to MP3. */
export const QUALITY_OPTIONS = [
  { label: 'Original (lossless when available)', value: 0 },
  { label: 'High · 320 kbps', value: 320_000 },
  { label: 'Normal · 192 kbps', value: 192_000 },
  { label: 'Data saver · 128 kbps', value: 128_000 },
] as const;

interface Settings {
  maxBitrate: number;
  /** Quality of downloaded songs (same scale as maxBitrate; 0 = original file). */
  downloadBitrate: number;
  /** Which side Library opens on (DESIGN.md "Home and Library"). */
  librarySide: 'music' | 'video';
  /** "Keep music playing": radio carries on when a queue reaches its last song (radio.ts). */
  keepPlaying: boolean;
}

interface SettingsState extends Settings {
  hydrate: () => Promise<void>;
  set: (patch: Partial<Settings>) => void;
}

const KEY = 'twuanflix.settings';
const defaults: Settings = { maxBitrate: 0, downloadBitrate: 320_000, librarySide: 'music', keepPlaying: true };

export const useSettings = create<SettingsState>((set, get) => ({
  ...defaults,
  hydrate: async () => set({ ...defaults, ...(await loadJson<Settings>(KEY)) }),
  set: (patch) => {
    set(patch);
    const { maxBitrate, downloadBitrate, librarySide, keepPlaying } = { ...get(), ...patch };
    saveJson(KEY, { maxBitrate, downloadBitrate, librarySide, keepPlaying });
  },
}));
