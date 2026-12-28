// Phones stay in portrait outside the video player. Tablets and iPads turn freely (DESIGN.md §3 "Wide
// screens"): iPadOS and Android 16 ignore an app's portrait lock on large screens anyway, and on older
// Android tablets the lock left the app as a narrow window with black bars at each side.
import * as ScreenOrientation from 'expo-screen-orientation';
import { Dimensions } from 'react-native';

/** The shorter side of a phone is under this (dp); the same line Android draws for "large screen". */
const LARGE_SCREEN = 600;

export function isLargeScreen(): boolean {
  const { width, height } = Dimensions.get('screen');
  return Math.min(width, height) >= LARGE_SCREEN;
}

/** Portrait on phones; nothing on large screens. Never throws. */
export function lockPortraitOnPhones(): void {
  if (isLargeScreen()) {
    ScreenOrientation.unlockAsync().catch(() => undefined);
    return;
  }
  ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.PORTRAIT_UP).catch(() => undefined);
}
