import * as SecureStore from 'expo-secure-store';
import { AppState, Platform } from 'react-native';

/**
 * iOS can relaunch the app in the background while the phone is locked (e.g. to hand over a finished
 * download). The keychain can't be read then, so reads wait until the app is in front. Elsewhere at once.
 */
export function whenReadable(): Promise<void> {
  const s = AppState.currentState;
  if (Platform.OS !== 'ios' || s === 'active' || s === 'unknown' || s == null) return Promise.resolve();
  return new Promise((resolve) => {
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active') {
        sub.remove();
        resolve();
      }
    });
  });
}

/** Reads a value, telling "not there" (value null) from "couldn't read" (ok false). */
export async function readJson<T>(key: string): Promise<{ ok: true; value: T | null } | { ok: false }> {
  await whenReadable();
  try {
    const raw = await SecureStore.getItemAsync(key);
    return { ok: true, value: raw ? (JSON.parse(raw) as T) : null };
  } catch {
    return { ok: false };
  }
}

export async function loadJson<T>(key: string): Promise<T | null> {
  await whenReadable();
  try {
    const raw = await SecureStore.getItemAsync(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

export async function saveJson(key: string, value: unknown): Promise<void> {
  if (value === null || value === undefined) await SecureStore.deleteItemAsync(key);
  else await SecureStore.setItemAsync(key, JSON.stringify(value));
}

export function randomId(): string {
  return Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
}
