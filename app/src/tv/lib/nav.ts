// The TV's sections and Back on a top-level screen (DESIGN.md §9 "Back and the remote"):
// panel → screen → the nav → the start section → leave the app (no "Exit?" prompt). Back on the nav never
// sends focus back into the content (Google: Back must never act as a toggle), and the start section is
// the last screen before the launcher (Google's "fixed start destination").
import { router, useFocusEffect } from 'expo-router';
import { useCallback } from 'react';
import { BackHandler } from 'react-native';
import { create } from 'zustand';

/**
 * The TV's sections (§9): Home, Watch, Library (music), Search, then Settings. Watch comes before Library
 * here, unlike the phone's tabs: a TV is mostly used for TV (owner, 2026-12-25).
 */
export const SECTIONS = [
  { key: 'home', label: 'Home', href: '/' },
  { key: 'watch', label: 'Watch', href: '/watch' },
  { key: 'library', label: 'Library', href: '/library' },
  { key: 'search', label: 'Search', href: '/search' },
  { key: 'settings', label: 'Settings', href: '/settings' },
] as const;
export type SectionKey = (typeof SECTIONS)[number]['key'];
/** Where the app opens and the last stop before leaving it (§9: Home once music arrived). */
export const START_SECTION: SectionKey = 'home';

export const useNav = create<{
  /** Focus is on one of the nav's items. */
  navFocused: boolean;
  /** Puts focus on the current section's nav item (set by the NavRow on screen). */
  focusNav: (() => void) | null;
}>(() => ({ navFocused: false, focusNav: null }));

export function goToSection(key: SectionKey) {
  const s = SECTIONS.find((x) => x.key === key);
  if (s) router.replace(s.href);
}

/** Back on a top-level screen (Home, Library, Watch, Search, Settings): content → nav → start section → out of the app. */
export function useTopLevelBack(section: SectionKey) {
  useFocusEffect(
    useCallback(() => {
      const sub = BackHandler.addEventListener('hardwareBackPress', () => {
        const { navFocused, focusNav } = useNav.getState();
        if (!navFocused && focusNav) {
          focusNav();
          return true;
        }
        if (section !== START_SECTION) {
          goToSection(START_SECTION);
          return true;
        }
        return false; // Android closes the app
      });
      return () => sub.remove();
    }, [section]),
  );
}
