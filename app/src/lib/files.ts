// File helpers for downloads (songs and videos), from the app's own native module (app/modules/twuanflix-files).
//
// - excludeFromBackup(path): keeps a downloaded file or folder out of iCloud / device backup (iOS). Apple says to
//   set it again each time a file is saved, since some file operations reset it. A no-op on Android and web.
// - freeSpace(): bytes free for downloads. iOS reports space for things the person asked for (it counts space
//   the system can clear); Android reports the app's storage. On web, or in a build without the module, it
//   returns a large number so nothing is blocked.
// - isNetworkMetered(): Android only: whether the active network is metered (mobile data or a metered hotspot);
//   "Wi-Fi only" downloads wait on a metered network. false on iOS and web; undefined when it can't tell
//   (a build without the module).
//
// Both accept a file:// URI (expo-file-system) or a plain path (the background downloader). Neither throws.
import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo';

interface TwuanflixFilesModule {
  excludeFromBackup(path: string): Promise<void>;
  freeSpace(): Promise<number>;
  isNetworkMetered?(): Promise<boolean>;
}

/** What freeSpace() returns when it can't tell (web, or an older build without the module): 1 TB. */
export const UNKNOWN_FREE_SPACE = 1024 ** 4;

const native: TwuanflixFilesModule | null =
  Platform.OS === 'web' ? null : requireOptionalNativeModule<TwuanflixFilesModule>('TwuanflixFiles');

/** True when the native module is in this build (false on web and in builds made before it was added). */
export const filesModuleAvailable = native != null;

export async function excludeFromBackup(path: string): Promise<void> {
  if (!native) return;
  try {
    await native.excludeFromBackup(path);
  } catch {
    // Best effort: a file that stays in backup still works.
  }
}

export async function freeSpace(): Promise<number> {
  if (!native) return UNKNOWN_FREE_SPACE;
  try {
    const bytes = await native.freeSpace();
    return Number.isFinite(bytes) && bytes >= 0 ? bytes : UNKNOWN_FREE_SPACE;
  } catch {
    return UNKNOWN_FREE_SPACE;
  }
}

export async function isNetworkMetered(): Promise<boolean | undefined> {
  if (Platform.OS !== 'android') return false;
  if (!native?.isNetworkMetered) return undefined;
  try {
    return await native.isNetworkMetered();
  } catch {
    return undefined;
  }
}
