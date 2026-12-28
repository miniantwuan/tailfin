import { create } from 'zustand';
import { randomId, readJson, saveJson } from './storage';

export interface Session {
  jellyfinUrl: string;
  /** Optional companion server for search + requests. */
  twuanflixUrl?: string;
  token: string;
  userId: string;
  userName: string;
  isAdmin: boolean;
}

interface SessionState {
  ready: boolean;
  deviceId: string;
  session: Session | null;
  hydrate: () => Promise<void>;
  signIn: (session: Session) => Promise<void>;
  update: (patch: Partial<Session>) => Promise<void>;
  signOut: () => Promise<void>;
}

const SESSION_KEY = 'twuanflix.session';
const DEVICE_KEY = 'twuanflix.deviceId';

export const useSession = create<SessionState>((set, get) => ({
  ready: false,
  deviceId: '',
  session: null,

  // Always ends with ready = true. Reads wait while iOS has the app in the background with the phone locked
  // (whenReadable). A new device id is made only when none is saved, never because a read failed (Jellyfin
  // would see a new device and lose its sessions).
  hydrate: async () => {
    const read = async <T,>(key: string) => {
      for (let i = 0; i < 3; i++) {
        const r = await readJson<T>(key);
        if (r.ok) return r;
        await new Promise((res) => setTimeout(res, 500));
      }
      return { ok: false as const };
    };
    try {
      const dev = await read<string>(DEVICE_KEY);
      let deviceId = dev.ok ? dev.value : null;
      if (dev.ok && !deviceId) {
        deviceId = randomId();
        await saveJson(DEVICE_KEY, deviceId).catch(() => undefined);
      }
      const saved = await read<Session>(SESSION_KEY);
      // Couldn't read: a stand-in id for this run only (not saved).
      set({ ready: true, deviceId: deviceId ?? randomId(), session: saved.ok ? saved.value : null });
    } catch {
      set({ ready: true, deviceId: get().deviceId || randomId() });
    }
  },

  signIn: async (session) => {
    await saveJson(SESSION_KEY, session);
    set({ session });
  },

  update: async (patch) => {
    const current = get().session;
    if (!current) return;
    const session = { ...current, ...patch };
    await saveJson(SESSION_KEY, session);
    set({ session });
  },

  signOut: async () => {
    await saveJson(SESSION_KEY, null);
    set({ session: null });
  },
}));

/** For non-React code (API clients, the player). Throws if signed out. */
export function currentSession(): Session & { deviceId: string } {
  const { session, deviceId } = useSession.getState();
  if (!session) throw new Error('Not signed in');
  return { ...session, deviceId };
}
