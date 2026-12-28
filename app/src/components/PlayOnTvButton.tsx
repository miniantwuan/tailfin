// "Play on TV" (DESIGN.md Watch › Player "Play on another screen (one button)", and §2 "Casting music"):
// one button for AirPlay and Chromecast, in the video player's and Now Playing's top bars. It opens a
// picker sheet (the native formSheet route app/play-on-tv.tsx): "This phone", each Chromecast found, and
// on iPhone "AirPlay and Bluetooth".
//
// AirPlay: Apple has no public API that opens its route picker from code; only a tap on an
// AVRoutePickerView does. So the "AirPlay and Bluetooth" row is ours to look at (icon, text, check), and
// expo-video's VideoAirPlayButton (an AVRoutePickerView) is stacked over the whole row, last in the row so
// it is on top, with its glyph tinted transparent. A tap anywhere on the row lands on Apple's button, which
// opens Apple's picker over the sheet; when that picker closes, the sheet closes too. Screen readers skip
// our copy of the row and reach Apple's button, labelled "AirPlay and Bluetooth".
import { MaterialIcons } from '@expo/vector-icons';
import { Ionicons } from './Icon';
import { router } from 'expo-router';
import { VideoAirPlayButton, type VideoPlayer } from 'expo-video';
import { useEffect, useState, type ReactNode } from 'react';
import { Alert, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { create } from 'zustand';
import { PREVIEW_AIRPLAY, connectCast, endCasting, setCastPurpose, startCastDiscovery, useCastAvailable, useCastDevice, useCastDevices } from '../lib/cast';
import { sheetBottomPadding } from '../lib/sheet';
import { colors, space, touch, type } from '../lib/theme';
import { IconButton } from './ui';

/** AirPlay is offered on iPhone (and in the web preview when it asks for the row). */
const AIRPLAY = Platform.OS === 'ios' || PREVIEW_AIRPLAY;

/** What the open picker needs from the screen that opened it. */
interface PickerContext {
  /** Video: Apple's picker lists TVs first; music: speakers too. */
  video: boolean;
  /** The video is on an AirPlay screen (expo-video's isExternalPlaybackActive). */
  airplayActive: boolean;
  /** How this screen stops casting ("Stop casting" in the video player); defaults to endCasting. */
  onStopCasting?: () => void;
}
const usePicker = create<PickerContext>(() => ({ video: false, airplayActive: false }));

/** The video is playing over AirPlay (iOS); always false elsewhere or without a player. */
function useAirPlayActive(p?: VideoPlayer): boolean {
  const [active, setActive] = useState(() => (Platform.OS === 'ios' && p ? Boolean(p.isExternalPlaybackActive) : false));
  useEffect(() => {
    if (Platform.OS !== 'ios' || !p) return;
    setActive(Boolean(p.isExternalPlaybackActive));
    const sub = p.addListener('isExternalPlaybackActiveChange', ({ isExternalPlaybackActive }) => setActive(isExternalPlaybackActive));
    return () => sub.remove();
  }, [p]);
  return active;
}

/**
 * Whether the Play on TV button shows: on iPhone always (AirPlay), elsewhere once a Cast device is found
 * (for videos, one with a screen).
 */
export function usePlayOnTvShown(video = false): boolean {
  const available = useCastAvailable();
  const devices = useCastDevices();
  const casting = useScreenCast(video);
  if (AIRPLAY || casting) return true;
  return video ? devices.some((d) => d.video) : available || devices.length > 0;
}

/** The connected Cast device, as far as this player is concerned: a speaker doesn't count for videos. */
function useScreenCast(video: boolean) {
  const casting = useCastDevice();
  return casting && (!video || casting.video) ? casting : null;
}

/**
 * The "Play on TV" IconButton. Shown on iPhone always (AirPlay), elsewhere once a Cast device is found;
 * renders nothing otherwise, but starts looking for Chromecasts as soon as it mounts (the player opening).
 */
export function PlayOnTvButton({
  player,
  onStopCasting,
  disabled,
  onPress,
  lookOnPress,
}: {
  /** The video player, so AirPlay counts as playing on a TV. Leave out for music. */
  player?: VideoPlayer;
  /** How this screen stops casting, used by "This phone" while casting. */
  onStopCasting?: () => void;
  disabled?: boolean;
  /** Told when the picker opens (the video player keeps its controls up). */
  onPress?: () => void;
  /**
   * Home: don't start looking for Chromecasts until the button is tapped, so an iPhone's local network
   * question isn't asked on the first screen after sign-in with nothing to explain it.
   */
  lookOnPress?: boolean;
}) {
  const shown = usePlayOnTvShown(!!player);
  const casting = useScreenCast(!!player);
  const airplayActive = useAirPlayActive(player);
  useEffect(() => {
    // iPhones only look for Cast devices once asked (see startCastDiscovery).
    if (!lookOnPress) startCastDiscovery().catch(() => undefined);
  }, [lookOnPress]);
  // Keep the open picker current (AirPlay starting, or the screen's stop handler changing).
  useEffect(() => {
    usePicker.setState({ video: !!player, airplayActive, onStopCasting });
  }, [player, airplayActive, onStopCasting]);
  if (!shown) return null;
  return (
    <IconButton
      name="tv-outline"
      label="Play on TV"
      active={!!casting || airplayActive}
      disabled={disabled}
      onPress={() => {
        usePicker.setState({ video: !!player, airplayActive, onStopCasting });
        onPress?.();
        if (lookOnPress) startCastDiscovery().catch(() => undefined);
        router.push('/play-on-tv');
      }}
    />
  );
}

function Row({ icon, label, checked, disabled, onPress, children }: { icon: ReactNode; label: string; checked: boolean; disabled?: boolean; onPress: () => void; children?: ReactNode }) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="radio"
      accessibilityState={{ checked, disabled: Boolean(disabled) }}
      accessibilityLabel={label}
      style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.surfaceRaised }]}
    >
      {icon}
      <Text style={[type.body, { flex: 1 }]} numberOfLines={1}>
        {label}
      </Text>
      {checked && <Ionicons name="checkmark" size={22} color={colors.accent} />}
      {children}
    </Pressable>
  );
}

const close = () => {
  if (router.canGoBack()) router.back();
};

/** The picker sheet (app/play-on-tv.tsx). */
export function PlayOnTvSheet() {
  const insets = useSafeAreaInsets();
  const all = useCastDevices();
  const { video, airplayActive, onStopCasting } = usePicker();
  // For a video, a connected speaker counts as nothing: "This phone" stays checked and the speaker isn't listed.
  const casting = useScreenCast(video);
  const connectedAny = useCastDevice();
  const isConnected = (d: { id: string; name: string }) => !!casting && (casting.id ? casting.id === d.id : casting.name === d.name);
  // Videos list only devices with a screen (the connected one always shows, so it can be seen checked).
  const devices = video ? all.filter((d) => d.video || isConnected(d)) : all;
  useEffect(() => {
    startCastDiscovery().catch(() => undefined);
  }, []);
  const onAirPlay = airplayActive && !casting;

  const choosePhone = () => {
    close();
    if (casting) (onStopCasting ?? (() => void endCasting().catch(() => undefined)))();
    // AirPlay can only be switched off in Apple's picker (or Control Centre); there's no API for it.
  };
  const chooseTv = async (d: { id: string; name: string }) => {
    close();
    if (isConnected(d)) return;
    try {
      // Moving from one TV (or a speaker, for a video) to another: let go of the first one.
      if (connectedAny) await endCasting();
      // A TV with the TV app opens the app, for music as much as for video (owner, 2026-12-26); anything
      // else gets the receiver page.
      await setCastPurpose(true);
      const ok = await connectCast(d.id);
      if (!ok) throw new Error('not found');
    } catch {
      Alert.alert(`Couldn't connect to ${d.name}`, 'Check that it’s on and on the same Wi-Fi, then try again.');
    }
  };

  return (
    <ScrollView style={styles.sheet} contentContainerStyle={{ paddingBottom: sheetBottomPadding(insets.bottom) }}>
      <View accessibilityRole="radiogroup" accessibilityLabel="Play on">
        <Row
          icon={<Ionicons name="phone-portrait-outline" size={22} color={colors.text} />}
          label="This phone"
          checked={!casting && !onAirPlay}
          onPress={choosePhone}
        />
        {devices.length > 0 ? (
          devices.map((d) => (
            <Row key={d.id} icon={<Ionicons name={d.video ? 'tv-outline' : 'volume-medium-outline'} size={22} color={colors.text} />} label={d.name} checked={isConnected(d)} onPress={() => chooseTv(d)} />
          ))
        ) : (
          <View style={styles.row}>
            <Ionicons name="tv-outline" size={22} color={colors.textDim} />
            <Text style={[type.label, { flex: 1, color: colors.textDim }]}>{video ? 'No TVs found on this Wi-Fi' : 'No TVs or speakers found on this Wi-Fi'}</Text>
          </View>
        )}
        {AIRPLAY && (
          <View style={styles.row}>
            {/* What you see; Apple's button on top of it takes the tap (and speaks for it). */}
            <View style={styles.rowContent} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" pointerEvents="none">
              <MaterialIcons name="airplay" size={22} color={colors.text} />
              <Text style={[type.body, { flex: 1 }]} numberOfLines={1}>
                AirPlay and Bluetooth
              </Text>
              {onAirPlay && <Ionicons name="checkmark" size={22} color={colors.accent} />}
            </View>
            <VideoAirPlayButton
              style={StyleSheet.absoluteFill}
              tint="transparent"
              activeTint="transparent"
              prioritizeVideoDevices={video}
              accessible
              accessibilityRole="button"
              accessibilityLabel={onAirPlay ? 'AirPlay and Bluetooth, playing' : 'AirPlay and Bluetooth'}
              accessibilityState={{ selected: onAirPlay }}
              // Apple's picker opens over this sheet; once it's done, the sheet has done its job too.
              onEndPresentingRoutes={close}
            />
          </View>
        )}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  sheet: { backgroundColor: colors.surface, paddingTop: space.sm },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.lg, minHeight: touch.row },
  rowContent: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: space.md, minHeight: touch.row },
});
