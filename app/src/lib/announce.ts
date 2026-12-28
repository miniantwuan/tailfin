import { useEffect } from 'react';
import { AccessibilityInfo, Platform } from 'react-native';

/**
 * Speaks a line that appears on screen to VoiceOver (DESIGN.md §4: a disabled Send says what's missing).
 * `accessibilityLiveRegion` does this on Android only; iPhone needs the announcement made by hand. It
 * waits a moment, so a line that changes while someone is typing is spoken once, after they pause.
 */
export function useAnnounce(text: string | undefined) {
  useEffect(() => {
    if (Platform.OS !== 'ios' || !text) return;
    const t = setTimeout(() => AccessibilityInfo.announceForAccessibility(text), 800);
    return () => clearTimeout(t);
  }, [text]);
}
