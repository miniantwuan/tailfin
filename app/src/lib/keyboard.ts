import { useEffect, useState } from 'react';
import { Keyboard, Platform } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

/**
 * Bottom padding that lifts a footer pinned to the bottom of a screen above the keyboard (DESIGN.md §2
 * "Send feedback", "Report a problem": Send stays in view while typing).
 *
 * The keyboard covers the bottom of the window on both systems: on iPhone always, and on Android because
 * the app draws edge to edge, so the window is not resized when the keyboard opens (seen in the emulator,
 * build 18: Send sat behind the keyboard). Its height is counted from the bottom of the screen, which is
 * also where a pushed screen and a modal sheet end. Not used on the web.
 */
export function useKeyboardLift(): number {
  const insets = useSafeAreaInsets();
  const [height, setHeight] = useState(0);
  useEffect(() => {
    if (Platform.OS === 'web') return;
    // Android has no "will" events.
    const ios = Platform.OS === 'ios';
    const show = Keyboard.addListener(ios ? 'keyboardWillShow' : 'keyboardDidShow', (e) => setHeight(e.endCoordinates.height));
    const hide = Keyboard.addListener(ios ? 'keyboardWillHide' : 'keyboardDidHide', () => setHeight(0));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  // iPhone: the keyboard's height already covers the bottom inset. Android reports the height without the
  // system navigation bar under it (emulator, build 19: the footer ended one bar's height too low), so the
  // inset is added there.
  if (height <= 0) return insets.bottom;
  return Platform.OS === 'android' ? height + insets.bottom : height;
}
