import { usePathname } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, Easing, Platform, StyleSheet, Text, View } from 'react-native';
import { announce, hideToast, ROOT_HOST, useScreenToastHost, useToast, type Toast } from '../lib/toast';
import { colors, radius, space, touch, type } from '../lib/theme';
import { TextButton } from './ui';

/** How long a Toast stays (DESIGN.md §2 "Toast"), longer while touched; with a screen reader on, until the person moves on. */
const SHOW_MS = 6000;
const SLIDE_MS = 150;
/** How far it slides up from. */
const SLIDE_FROM = space.xl;

/**
 * Draws the current Toast `space.sm` above `bottom` (the top of the mini player, tab bar, pinned footer or
 * bottom safe area; the root layout works that out). Floats over the screen without taking its taps.
 */
export function ToastHost({ bottom, id = ROOT_HOST }: { bottom: number; id?: string }) {
  const toast = useToast((s) => s.toast);
  // Only the topmost screen's host draws it (lib/toast.ts).
  const front = useToast((s) => s.hosts[s.hosts.length - 1] === id);
  if (!toast || !front) return null;
  // A new toast is a new element, so its slide and timer start fresh.
  return (
    <View pointerEvents="box-none" style={[StyleSheet.absoluteFill, { justifyContent: 'flex-end' }]}>
      <ToastBar key={toast.id} toast={toast} bottom={bottom} />
    </View>
  );
}

function ToastBar({ toast, bottom }: { toast: Toast; bottom: number }) {
  const pathname = usePathname();
  const [screenReader, setScreenReader] = useState(false);
  const slide = useRef(new Animated.Value(1)).current;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const stopTimer = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  const startTimer = () => {
    stopTimer();
    // With a screen reader it stays while there is an Undo to reach; a plain note still goes away.
    if (!screenReader || !toast.undo) timer.current = setTimeout(() => hideToast(toast.id), SHOW_MS);
  };

  useEffect(() => {
    let live = true;
    // The web preview always says a screen reader is on; phones say what's true.
    if (Platform.OS !== 'web') AccessibilityInfo.isScreenReaderEnabled().then((on) => live && setScreenReader(on)).catch(() => undefined);
    AccessibilityInfo.isReduceMotionEnabled()
      .then((reduce) => {
        if (!live) return;
        // Reduce Motion: it just appears.
        if (reduce) slide.setValue(0);
        else Animated.timing(slide, { toValue: 0, duration: SLIDE_MS, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start();
      })
      .catch(() => slide.setValue(0));
    return () => {
      live = false;
    };
  }, []);

  // Without a screen reader it goes after 6 seconds; with one it stays until the person leaves the screen
  // (the root layout closes it then).
  useEffect(() => {
    startTimer();
    return stopTimer;
  }, [screenReader]);
  // The first host to draw it ties it to this screen; it closes when the screen leaves the front (root layout).
  useEffect(() => {
    if (!toast.path) useToast.setState((s) => (s.toast?.id === toast.id ? { toast: { ...s.toast, path: pathname } } : s));
  }, []);

  const undo = async () => {
    const u = toast.undo;
    hideToast(toast.id);
    if (!u) return;
    try {
      await u.run();
      announce(`${u.name} is back`);
    } catch {
      // The caller says why (its "Couldn't save that" Alert).
    }
  };

  return (
    <Animated.View
      onTouchStart={stopTimer}
      onTouchEnd={startTimer}
      onTouchCancel={startTimer}
      style={[
        styles.bar,
        { marginBottom: bottom + space.sm, opacity: slide.interpolate({ inputRange: [0, 1], outputRange: [1, 0] }) },
        { transform: [{ translateY: slide.interpolate({ inputRange: [0, 1], outputRange: [0, SLIDE_FROM] }) }] },
      ]}
    >
      {/* Up to 3 lines and never cut off, at any text size (DESIGN.md §2 "Toast"). */}
      <Text style={[type.body, { flex: 1 }]}>
        {toast.message}
      </Text>
      {toast.undo && <TextButton title="Undo" onPress={undo} />}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    marginHorizontal: space.lg,
    minHeight: touch.min + space.sm,
    paddingVertical: space.sm,
    paddingHorizontal: space.lg,
    backgroundColor: colors.surfaceRaised,
    borderRadius: radius.md,
    // Always outlined, so it never reads as one bar with the mini player (DESIGN.md §2 "Toast").
    borderWidth: 1,
    borderColor: colors.border,
  },
});

/** A screen's own Toast host (Now Playing, sheets): draws the Toast while this screen is in front. */
export function ScreenToastHost({ id, bottom }: { id: string; bottom: number }) {
  useScreenToastHost(id);
  return <ToastHost id={id} bottom={bottom} />;
}
