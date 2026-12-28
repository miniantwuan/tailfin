// The slide-out menu (DESIGN.md §2 "Menu and tabs"): opened from the menu button on every tab's title
// row, drawn by <AppMenu /> in the root layout over everything.
import { useQuery } from '@tanstack/react-query';
import type { RefObject } from 'react';
import type { HostInstance } from 'react-native';
import { create } from 'zustand';
import { myPicture } from './jellyfin';
import { useSession } from './session';

/** Which kind the screen behind the menu is about: Your recap opens on that side. */
export type MenuSide = 'music' | 'video';

interface MenuState {
  open: boolean;
  side: MenuSide;
  /** The menu button that opened it: focus goes back there when the menu closes without a choice. */
  opener: RefObject<HostInstance | null> | null;
}

export const useMenu = create<MenuState>(() => ({ open: false, side: 'music', opener: null }));

export function openMenu(side: MenuSide, opener: RefObject<HostInstance | null>) {
  useMenu.setState({ open: true, side, opener });
}

export function closeMenu() {
  useMenu.setState({ open: false });
}

/** The signed-in person's Jellyfin picture, or undefined when they have none (the placeholder shows). */
export function useMyPicture() {
  const userId = useSession((s) => s.session?.userId);
  const q = useQuery({ queryKey: ['me', 'picture', userId], queryFn: myPicture, enabled: Boolean(userId), staleTime: 30 * 60_000 });
  return q.data ?? undefined;
}
