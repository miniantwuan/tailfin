import { Ionicons } from './Icon';
import { router, type Href } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  Animated,
  Easing,
  Modal,
  Platform,
  PanResponder,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type HostInstance,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { closeMenu, openMenu, useMenu, useMyPicture, type MenuSide } from '../lib/menu';
import { useSession } from '../lib/session';
import { colors, radius, space, touch, type } from '../lib/theme';
import { Artwork, type IconName } from './ui';

/** DESIGN.md §2 "Menu and tabs": slides in over 250 ms, out over 200 ms; 80% of the width, at most 320pt. */
const OPEN_MS = 250;
const CLOSE_MS = 200;
const MAX_WIDTH = 320;
/** Sizes from the rule: the picture on the button and in the menu's top row. */
const BUTTON_PICTURE = 32;
const MENU_PICTURE = 56;
/** The 44pt box sits this far left of the gutter, so the visible picture's edge is on the gutter (DESIGN.md §3). */
export const MENU_BUTTON_INSET = (touch.min - BUTTON_PICTURE) / 2;
/**
 * The menu badge (DESIGN.md "Menu and tabs"): an 18pt circle, a 2pt `bg` ring around a 14pt `surfaceRaised`
 * disc with the `menu` glyph at 10pt, its right and bottom edges 2pt outside the picture's.
 */
const BADGE = 18;
const BADGE_RING = 2;
const BADGE_GLYPH = 10;
const BADGE_OUTSET = 2;
const BADGE_AT = MENU_BUTTON_INSET + BUTTON_PICTURE + BADGE_OUTSET - BADGE;
/** A touch that moves this far, mostly to the left, is a swipe to close (DESIGN.md "Menu and tabs"). */
const SWIPE_SLOP = 8;
/** A press this soon after a drag ended is the drag's own click (web only), not a choice. */
const DRAG_CLICK_MS = 400;

/** Moves the screen reader's focus to `el` (phones only; the web preview has no screen reader focus to move). */
function focusOn(el: HostInstance | null) {
  if (el && Platform.OS !== 'web') AccessibilityInfo.sendAccessibilityEvent(el, 'focus');
}

/**
 * The menu button at the left of every tab's title row: the person's picture in a 44×44 box. `side` is
 * what the screen behind is about, so Your recap opens on that side.
 */
export function MenuButton({ side }: { side: MenuSide }) {
  const ref = useRef<HostInstance>(null);
  const picture = useMyPicture();
  const open = useMenu((s) => s.open);
  return (
    <Pressable
      ref={ref}
      onPress={() => openMenu(side, ref)}
      accessibilityRole="button"
      accessibilityLabel="Menu"
      accessibilityHint="Your recap, music taste, requests and settings"
      accessibilityState={{ expanded: open }}
      style={({ pressed }) => [styles.button, { opacity: pressed ? 0.5 : 1 }]}
    >
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <Artwork uri={picture} size={BUTTON_PICTURE} rounded placeholderIcon="person" />
      </View>
      {/* So people can tell it opens something: neutral, never a count or a notification colour. */}
      <View style={styles.badge} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" pointerEvents="none">
        <View style={styles.badgeDisc}>
          <Ionicons name="menu" size={BADGE_GLYPH} color={colors.text} />
        </View>
      </View>
    </Pressable>
  );
}

const ROWS: { label: string; icon: IconName; to: (side: MenuSide) => Href }[] = [
  { label: 'Your recap', icon: 'stats-chart-outline', to: (side) => ({ pathname: '/recap', params: { kind: side } }) },
  { label: 'Your music taste', icon: 'options-outline', to: () => '/music-taste' },
  { label: 'Requests', icon: 'paper-plane-outline', to: () => '/requests' },
  { label: 'Settings', icon: 'settings-outline', to: () => '/settings' },
];

/** The slide-out menu itself, drawn once in the root layout over everything (tab bar and mini player included). */
export function AppMenu() {
  const open = useMenu((s) => s.open);
  const name = useSession((s) => s.session?.userName ?? '');
  const picture = useMyPicture();
  const { width: screenWidth } = useWindowDimensions();
  const width = Math.min(MAX_WIDTH, Math.round(screenWidth * 0.8));

  const [shown, setShown] = useState(false);
  const [reduceMotion, setReduceMotion] = useState(false);
  // 0 closed, 1 open; `drag` follows the finger while the panel is swiped to the left (never right).
  const progress = useRef(new Animated.Value(0)).current;
  const drag = useRef(new Animated.Value(0)).current;
  const nameRef = useRef<HostInstance>(null);
  // Set when a row was chosen: focus then goes to the new screen, not back to the menu button.
  const chose = useRef(false);

  useEffect(() => {
    let live = true;
    if (open) {
      chose.current = false;
      drag.setValue(0);
      setShown(true);
      AccessibilityInfo.isReduceMotionEnabled()
        .catch(() => false)
        .then((reduce) => {
          if (!live) return;
          setReduceMotion(reduce);
          Animated.timing(progress, { toValue: 1, duration: OPEN_MS, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start(() => {
            if (!live) return;
            AccessibilityInfo.announceForAccessibility('Menu');
            setTimeout(() => focusOn(nameRef.current), 400);
          });
        });
    } else if (shown) {
      Animated.timing(progress, { toValue: 0, duration: CLOSE_MS, easing: Easing.in(Easing.cubic), useNativeDriver: true }).start(() => {
        if (!live) return;
        setShown(false);
        drag.setValue(0);
        // Closed without a choice: back to the button that opened it.
        const opener = useMenu.getState().opener?.current ?? null;
        if (!chose.current) setTimeout(() => focusOn(opener), 300);
      });
    }
    return () => {
      live = false;
    };
  }, [open]);

  // Swipe left to close, wherever the finger starts: the top row, a menu row or the scrim. It sits on a
  // wrapper around both and claims the touch in the capture phase, so a row that already has the touch
  // (a Pressable) hands it over: that row's press is cancelled (its pressed look clears, it isn't chosen).
  // The panel follows the finger and springs back if let go early. Right, up and down do nothing.
  // Any drag past the slop is claimed, so a row is never chosen by a drag (on a phone a short drag inside
  // the row would otherwise still press it); only a mostly-leftward one moves or closes the panel.
  const moved = (g: { dx: number; dy: number }) => Math.abs(g.dx) > SWIPE_SLOP || Math.abs(g.dy) > SWIPE_SLOP;
  const leftward = (g: { dx: number; dy: number }) => g.dx < -SWIPE_SLOP && Math.abs(g.dx) > Math.abs(g.dy);
  const pan = useRef(
    PanResponder.create({
      onMoveShouldSetPanResponderCapture: (_e, g) => moved(g),
      onMoveShouldSetPanResponder: (_e, g) => moved(g),
      // Once it's a drag, nothing else takes it back.
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: () => {
        draggedAt.current = Date.now();
      },
      onPanResponderMove: (_e, g) => drag.setValue(leftward(g) ? g.dx : 0),
      onPanResponderRelease: (_e, g) => {
        draggedAt.current = Date.now();
        if (leftward(g) && (g.dx < -widthRef.current / 3 || g.vx < -0.5)) closeMenu();
        else Animated.spring(drag, { toValue: 0, useNativeDriver: true, bounciness: 0 }).start();
      },
      onPanResponderTerminate: () => {
        draggedAt.current = Date.now();
        Animated.spring(drag, { toValue: 0, useNativeDriver: true, bounciness: 0 }).start();
      },
    }),
  ).current;
  const widthRef = useRef(width);
  widthRef.current = width;
  // On phones the claimed touch already cancels the row's press. On the web build a press is the browser's
  // click, which still fires after a drag, so a tap that ends a drag is ignored there too.
  const draggedAt = useRef(0);
  const justDragged = () => {
    const recent = Date.now() - draggedAt.current < DRAG_CLICK_MS;
    draggedAt.current = 0;
    return recent;
  };

  const choose = (to: Href) => {
    if (justDragged()) return;
    chose.current = true;
    closeMenu();
    router.push(to);
  };

  // Reduce Motion: the panel fades in and out where it stands instead of sliding.
  const slide = reduceMotion ? 0 : progress.interpolate({ inputRange: [0, 1], outputRange: [-width, 0] });
  const panelX = Animated.add(slide, drag);
  const dragged = drag.interpolate({ inputRange: [-width, 0], outputRange: [0, 1], extrapolate: 'clamp' });
  const scrimOpacity = Animated.multiply(progress, dragged);
  const side = useMenu((s) => s.side);

  return (
    <Modal visible={shown} transparent animationType="none" onRequestClose={closeMenu} statusBarTranslucent navigationBarTranslucent>
      {/* Screen readers reach only the panel and the scrim (iOS; the Modal does it on Android). */}
      {/* The swipe handlers cover the panel and the scrim (DESIGN.md: "wherever the finger starts"). */}
      <View style={StyleSheet.absoluteFill} accessibilityViewIsModal onAccessibilityEscape={closeMenu} {...pan.panHandlers}>
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: colors.scrim, opacity: scrimOpacity }]} />
        <Animated.View
          style={[styles.panel, { width, opacity: reduceMotion ? progress : 1, transform: [{ translateX: panelX }] }]}
        >
          <SafeAreaView edges={['top', 'bottom', 'left']} style={{ flex: 1 }}>
            <View ref={nameRef} accessible accessibilityLabel={name} style={styles.who}>
              <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
                <Artwork uri={picture} size={MENU_PICTURE} rounded placeholderIcon="person" />
              </View>
              <Text style={[type.heading, { flex: 1 }]} numberOfLines={1}>
                {name}
              </Text>
            </View>
            <View style={styles.hairline} />
            {ROWS.map((r) => (
              <Pressable
                key={r.label}
                onPress={() => choose(r.to(side))}
                accessibilityRole="button"
                accessibilityLabel={r.label}
                style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.surfaceRaised }]}
              >
                <Ionicons name={r.icon} size={22} color={colors.textDim} />
                <Text style={type.body} numberOfLines={1}>
                  {r.label}
                </Text>
              </Pressable>
            ))}
          </SafeAreaView>
        </Animated.View>
        {/* The scrim: one button, after the last row for screen readers. */}
        <Pressable onPress={() => !justDragged() && closeMenu()} accessibilityRole="button" accessibilityLabel="Close menu" style={[styles.scrimTap, { left: width }]} />
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  button: { width: touch.min, height: touch.min, alignItems: 'center', justifyContent: 'center', marginLeft: -MENU_BUTTON_INSET },
  badge: {
    position: 'absolute',
    left: BADGE_AT,
    top: BADGE_AT,
    width: BADGE,
    height: BADGE,
    borderRadius: BADGE / 2,
    backgroundColor: colors.bg,
    padding: BADGE_RING,
  },
  badgeDisc: { flex: 1, borderRadius: (BADGE - BADGE_RING * 2) / 2, backgroundColor: colors.surfaceRaised, alignItems: 'center', justifyContent: 'center' },
  panel: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    backgroundColor: colors.surface,
    borderTopRightRadius: radius.lg,
    borderBottomRightRadius: radius.lg,
    overflow: 'hidden',
  },
  who: { flexDirection: 'row', alignItems: 'center', gap: space.md, padding: space.lg },
  hairline: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border, marginBottom: space.sm },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.lg, minHeight: touch.row, paddingHorizontal: space.lg },
  scrimTap: { position: 'absolute', top: 0, bottom: 0, right: 0 },
});
