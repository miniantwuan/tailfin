// Web fallback (used for previews only; the real app runs on phones).
export function whenReadable(): Promise<void> {
  return Promise.resolve();
}

export async function readJson<T>(key: string): Promise<{ ok: true; value: T | null } | { ok: false }> {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    return { ok: true, value: raw ? (JSON.parse(raw) as T) : null };
  } catch {
    return { ok: false };
  }
}

export async function loadJson<T>(key: string): Promise<T | null> {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

export async function saveJson(key: string, value: unknown): Promise<void> {
  try {
    if (value === null || value === undefined) globalThis.localStorage?.removeItem(key);
    else globalThis.localStorage?.setItem(key, JSON.stringify(value));
  } catch {
    // storage blocked
  }
}

export function randomId(): string {
  return Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
}
