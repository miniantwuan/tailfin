// TV-only settings (DESIGN.md §9, docs/TV-APP.md §6), kept apart from the phone's settings.
import { create } from 'zustand';
import { loadJson, saveJson } from '../../lib/storage';

interface TvSettings {
  /**
   * "My TV or receiver plays Dolby/DTS": Dolby and DTS audio go to the TV or receiver as they are
   * (tvPlaybackTarget({ passthrough })). Off: Jellyfin converts only the audio. On by default: the
   * owner's Shield feeds an AV receiver (owner, 2026-12-01).
   */
  passthrough: boolean;
}

const KEY = 'twuanflix.tvSettings';
const defaults: TvSettings = { passthrough: true };

export const useTvSettings = create<TvSettings & { hydrate(): Promise<void>; set(patch: Partial<TvSettings>): void }>((set, get) => ({
  ...defaults,
  hydrate: async () => set({ ...defaults, ...((await loadJson<Partial<TvSettings>>(KEY)) ?? {}) }),
  set: (patch) => {
    set(patch);
    saveJson(KEY, { passthrough: get().passthrough }).catch(() => undefined);
  },
}));
