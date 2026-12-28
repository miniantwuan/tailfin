// The one Toast (DESIGN.md §2 "Toast (popup, usually with Undo)"): a quick change that can be undone and needs no
// decision. One at a time; a new one replaces the old. Only one host draws it: the topmost screen's
// (Now Playing and sheets have their own while open; everything else uses the root layout's), so the
// Toast shows where the person is and is announced once.
import { useFocusEffect } from 'expo-router';
import { useCallback } from 'react';
import { AccessibilityInfo, Platform } from 'react-native';
import { create } from 'zustand';

export interface ToastUndo {
  /** Takes the change back. If it throws, the caller shows its own "Couldn't save that" Alert. */
  run: () => void | Promise<void>;
  /** What comes back, for the announcement "<name> is back". */
  name: string;
}

export interface Toast {
  id: number;
  message: string;
  undo?: ToastUndo;
  /** What it's about ("song:<id>", "artist:<name>", "family:<key>"): undoing that change any other way closes it. */
  subject?: string;
  /** The screen it belongs to, claimed by the host that first draws it: it closes when that screen leaves the front. */
  path?: string;
}

/** The root layout's host, always at the bottom of the stack. */
export const ROOT_HOST = 'root';

interface ToastState {
  toast: Toast | null;
  /** Hosts of the screens showing now, bottom to top; the last one draws the Toast. */
  hosts: string[];
  /**
   * How far above the bottom edge the root host puts the Toast, when a screen asks for its own spot (a
   * pinned footer): `null` uses the usual spot above the mini player, tab bar or bottom safe area.
   */
  anchor: number | null;
  /** Height of the tab bar plus the mini player above it (measured by the tabs layout). */
  tabChrome: number;
  /** Height of the mini player detail screens get from the root layout, without its top padding (0 while hidden). */
  rootChrome: number;
}

let nextId = 1;

export const useToast = create<ToastState>(() => ({ toast: null, hosts: [ROOT_HOST], anchor: null, tabChrome: 0, rootChrome: 0 }));

export function announce(text: string) {
  // Queued behind whatever is being read, so it doesn't cut anything off (iOS); Android queues announcements anyway.
  if (Platform.OS === 'ios') AccessibilityInfo.announceForAccessibilityWithOptions(text, { queue: true });
  else AccessibilityInfo.announceForAccessibility(text);
}

/** Shows a Toast, replacing any that's showing, and announces it once. */
export function showToast(message: string, undo?: ToastUndo, subject?: string) {
  useToast.setState({ toast: { id: nextId++, message, undo, subject } });
  announce(`${message}${undo ? ' Undo available.' : ''}`);
}

export function hideToast(id?: number) {
  const { toast } = useToast.getState();
  if (toast && (id === undefined || toast.id === id)) useToast.setState({ toast: null });
}

/** Closes the Toast about `subject`, if one is showing (its change was undone some other way). */
export function hideToastAbout(subject: string) {
  const { toast } = useToast.getState();
  if (toast?.subject === subject) useToast.setState({ toast: null });
}

/** The root layout calls this as the front screen changes: a Toast belongs to the screen it was shown on. */
export function noteFrontScreen(pathname: string) {
  const { toast } = useToast.getState();
  if (toast?.path && toast.path !== pathname) useToast.setState({ toast: null });
}

/** A screen's own host (Now Playing, sheets): while the screen is in front, its host draws the Toast. */
export function useScreenToastHost(id: string) {
  useFocusEffect(
    useCallback(() => {
      useToast.setState((s) => ({ hosts: [...s.hosts.filter((h) => h !== id), id] }));
      return () => useToast.setState((s) => ({ hosts: s.hosts.filter((h) => h !== id) }));
    }, [id]),
  );
}

/**
 * For a screen with a pinned footer: while it's showing, the Toast sits `space.sm` above `bottom` (the
 * footer's height including the bottom safe area) instead of above the mini player.
 */
export function useToastAnchor(bottom: number | null) {
  useFocusEffect(
    useCallback(() => {
      useToast.setState({ anchor: bottom });
      return () => useToast.setState({ anchor: null });
    }, [bottom]),
  );
}

// Web preview only: lets tools/ui-preview/capture.cjs show a Toast for screenshots.
if (Platform.OS === 'web' && typeof window !== 'undefined') {
  (window as unknown as { __twuanflixToast?: (m: string, name?: string) => void }).__twuanflixToast = (m, name) =>
    showToast(m, name ? { name, run: () => undefined } : undefined);
}
