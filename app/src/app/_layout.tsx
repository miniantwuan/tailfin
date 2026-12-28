import { QueryClientProvider } from '@tanstack/react-query';
import { queryClient } from '../lib/queryClient';
import { Redirect, Stack, useGlobalSearchParams, usePathname, useSegments } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import { View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider, SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { AppMenu } from '../components/AppMenu';
import { MiniPlayer } from '../components/MiniPlayer';
import { ToastHost } from '../components/Toast';
import { WhatsNewGate } from '../components/WhatsNew';
import { noteFrontScreen, useToast } from '../lib/toast';
// Web preview only: lets the capture script see and answer Alerts.
import '../lib/previewAlerts';
import { Loading } from '../components/ui';
import { installCrashLog, setCurrentScreen } from '../lib/crashLog';
import { noteScreen } from '../lib/feedback';
import { useSession } from '../lib/session';
import { useSettings } from '../lib/settings';
import { loadDownloads } from '../lib/downloads';
import { CastBridge } from '../lib/musicCast';
// Registers the platform's video download engine (phones: .native.ts; web preview: .ts).
import '../lib/videoDownloadEngine';
import { videoDownloads } from '../lib/videoDownloads';
import { checkServerAddresses } from '../lib/twuanflix';
import { startResume } from '../lib/resume';
// Loaded for what it does on its own: radio carries on when a queue reaches its last song.
import '../lib/radio';
import { lockPortraitOnPhones } from '../lib/orientation';
import { colors, radius, space } from '../lib/theme';

installCrashLog();

export default function RootLayout() {
  const ready = useSession((s) => s.ready);
  const signedIn = useSession((s) => Boolean(s.session));
  const segments = useSegments();
  const pathname = usePathname();
  const params = useGlobalSearchParams<{ first?: string }>();
  useEffect(() => {
    setCurrentScreen(pathname);
    noteScreen(pathname);
    noteFrontScreen(pathname);
  }, [pathname]);

  useEffect(() => {
    useSession.getState().hydrate();
    useSettings.getState().hydrate();
    loadDownloads();
    // Video downloads: load the list and re-attach running downloads at once, signed in or not (iOS may have
    // relaunched the app in the background to hand over a finished one). The engine follows whoever signs in.
    videoDownloads.init().catch((err) => console.warn('Video downloads: start-up failed', err));
    // Phones: portrait everywhere; only the video player allows landscape (it unlocks this itself). Tablets turn freely.
    lockPortraitOnPhones();
  }, []);

  useEffect(() => {
    if (!signedIn) queryClient.clear();
  }, [signedIn]);

  // After signing in (or in as someone else): the engine shows that person's downloads, checks them against
  // the server and sends their offline plays. Repeat calls only follow the user.
  useEffect(() => {
    if (ready && signedIn) videoDownloads.init().catch((err) => console.warn('Video downloads: start-up failed', err));
    // People signed in at older addresses move to the server's current ones (lib/address.ts).
    if (ready && signedIn) void checkServerAddresses();
    // Resume listening: the spot from last time (this phone's, or a newer one from another device), paused.
    if (ready && signedIn) startResume();
  }, [ready, signedIn]);

  if (!ready) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.bg }}>
        <Loading />
      </View>
    );
  }

  const onLogin = segments[0] === 'login';
  // Tabs render their own mini player above the tab bar; detail pages get one here.
  // The first DJ tap's music taste page has a pinned "Start the DJ" footer instead (DESIGN.md "First DJ tap").
  const firstDjTap = segments[0] === 'music-taste' && params.first === '1';
  const showMiniPlayer =
    !firstDjTap &&
    ['album', 'artist', 'playlist', 'settings', 'settings-quality', 'settings-problem', 'music-artist', 'mix', 'invites', 'watch', 'recap', 'genre', 'requests', 'music-taste', 'taste-artists'].includes(segments[0] ?? '');
  const onTabs = segments[0] === '(tabs)';

  return (
    // Needed for press-and-hold dragging in the queue.
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <QueryClientProvider client={queryClient}>
          <StatusBar style="light" />
          {/* Music, and a video left on the TV, follow the Cast device from here (renders nothing). */}
          <CastBridge />
          {!signedIn && !onLogin && <Redirect href="/login" />}
          {signedIn && onLogin && <Redirect href="/" />}
          <View style={{ flex: 1, backgroundColor: colors.bg }}>
            <Stack
              screenOptions={{
                headerStyle: { backgroundColor: colors.bg },
                headerTintColor: colors.text,
                headerShadowVisible: false,
                headerBackButtonDisplayMode: 'minimal',
                contentStyle: { backgroundColor: colors.bg },
              }}
            >
              <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
              <Stack.Screen name="login" options={{ headerShown: false }} />
              <Stack.Screen name="album/[id]" options={{ title: '' }} />
              <Stack.Screen name="artist/[id]" options={{ title: '' }} />
              <Stack.Screen name="playlist/[id]" options={{ title: '' }} />
              <Stack.Screen name="music-artist/[id]" options={{ title: '' }} />
              <Stack.Screen name="mix/[id]" options={{ title: '' }} />
              <Stack.Screen name="invites/index" options={{ title: 'Invites' }} />
              <Stack.Screen name="invites/new" options={{ presentation: 'modal', title: 'New invite' }} />
              <Stack.Screen name="player" options={{ presentation: 'modal', headerShown: false }} />
              <Stack.Screen name="queue" options={{ presentation: 'modal', title: 'Up next' }} />
              <Stack.Screen
                name="track-menu"
                options={{
                  presentation: 'formSheet',
                  headerShown: false,
                  sheetAllowedDetents: 'fitToContents',
                  sheetGrabberVisible: true,
                  sheetCornerRadius: radius.lg,
                  contentStyle: { backgroundColor: colors.surface },
                }}
              />
              <Stack.Screen
                name="video-menu"
                options={{
                  presentation: 'formSheet',
                  headerShown: false,
                  sheetAllowedDetents: 'fitToContents',
                  sheetGrabberVisible: true,
                  sheetCornerRadius: radius.lg,
                  contentStyle: { backgroundColor: colors.surface },
                }}
              />
              <Stack.Screen
                name="video-tracks"
                options={{
                  presentation: 'formSheet',
                  headerShown: false,
                  sheetAllowedDetents: 'fitToContents',
                  sheetGrabberVisible: true,
                  sheetCornerRadius: radius.lg,
                  contentStyle: { backgroundColor: colors.surface },
                }}
              />
              <Stack.Screen
                name="play-on-tv"
                options={{
                  presentation: 'formSheet',
                  headerShown: false,
                  sheetAllowedDetents: 'fitToContents',
                  sheetGrabberVisible: true,
                  sheetCornerRadius: radius.lg,
                  contentStyle: { backgroundColor: colors.surface },
                }}
              />
              {/* Once after an update (DESIGN.md §2 "What's new"). */}
              <Stack.Screen
                name="whats-new"
                options={{
                  presentation: 'formSheet',
                  headerShown: false,
                  sheetAllowedDetents: 'fitToContents',
                  sheetGrabberVisible: true,
                  sheetCornerRadius: radius.lg,
                  contentStyle: { backgroundColor: colors.surface },
                }}
              />
              <Stack.Screen name="recap" options={{ title: 'Your recap' }} />
              {/* Opened from the menu (DESIGN.md §2 "Menu and tabs"). */}
              <Stack.Screen name="requests" options={{ title: 'Requests' }} />
              <Stack.Screen name="music-taste" options={{ title: 'Your music taste' }} />
              <Stack.Screen name="taste-artists" options={{ title: 'All artists' }} />
              <Stack.Screen
                name="artist-menu"
                options={{
                  presentation: 'formSheet',
                  headerShown: false,
                  sheetAllowedDetents: 'fitToContents',
                  sheetGrabberVisible: true,
                  sheetCornerRadius: radius.lg,
                  contentStyle: { backgroundColor: colors.surface },
                }}
              />
              <Stack.Screen name="genre/[id]" options={{ title: '' }} />
              <Stack.Screen name="settings" options={{ title: 'Settings' }} />
              <Stack.Screen
                name="settings-quality"
                options={({ route }) => ({ title: (route.params as { kind?: string } | undefined)?.kind === 'download' ? 'Song download quality' : 'Streaming quality' })}
              />
              <Stack.Screen name="settings-server" options={{ title: 'Server' }} />
              <Stack.Screen name="settings-problem" options={{ title: 'Last problem' }} />
              <Stack.Screen name="sign-in-tv" options={{ title: 'Sign in on a TV' }} />
              {/* Short form: no mini player (not in showMiniPlayer). */}
              <Stack.Screen name="feedback" options={{ title: 'Send feedback' }} />
              {/* A modal, so it also opens above Now Playing (the song menu there offers it). */}
              <Stack.Screen name="report-problem" options={{ presentation: 'modal', title: 'Report a problem' }} />
              <Stack.Screen name="video/[type]/[id]" options={{ presentation: 'modal', title: 'Request' }} />
              <Stack.Screen name="watch/movie/[id]" options={{ title: '', headerTransparent: true, headerStyle: { backgroundColor: 'transparent' }, headerShadowVisible: false }} />
              <Stack.Screen name="watch/show/[id]" options={{ title: '', headerTransparent: true, headerStyle: { backgroundColor: 'transparent' }, headerShadowVisible: false }} />
              <Stack.Screen name="watch/library/[id]" options={{ title: '' }} />
              <Stack.Screen name="watch/category/[key]" options={{ title: '' }} />
              <Stack.Screen name="watch-player" options={{ presentation: 'fullScreenModal', headerShown: false, animation: 'fade' }} />
            </Stack>
            {showMiniPlayer && (
              <SafeAreaView
                edges={['bottom']}
                style={{ backgroundColor: colors.bg, paddingTop: space.xs }}
                // Without the padding above the mini player, so the Toast's gap is space.sm here too.
                onLayout={(e) => useToast.setState({ rootChrome: e.nativeEvent.layout.height - space.xs })}
              >
                <MiniPlayer />
              </SafeAreaView>
            )}
            {signedIn && !onLogin && <RootToast onTabs={onTabs} withMiniPlayer={showMiniPlayer} />}
          </View>
          {/* The slide-out menu, over everything (tab bar and mini player included). */}
          {signedIn && <AppMenu />}
          <WhatsNewGate onTabs={onTabs} />
        </QueryClientProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

/**
 * The Toast's spot (DESIGN.md §2 "Toast"): above the mini player, else above the tab bar or the bottom safe
 * area; a screen with a pinned footer gives its own (useToastAnchor). Now Playing, a modal, draws its own.
 */
function RootToast({ onTabs, withMiniPlayer }: { onTabs: boolean; withMiniPlayer: boolean }) {
  const insets = useSafeAreaInsets();
  const anchor = useToast((s) => s.anchor);
  const tabChrome = useToast((s) => s.tabChrome);
  const rootChrome = useToast((s) => s.rootChrome);
  const bottom = anchor ?? (onTabs ? tabChrome : withMiniPlayer ? rootChrome : insets.bottom);
  return <ToastHost bottom={bottom} />;
}

export { RootErrorBoundary as ErrorBoundary } from '../components/ScreenError';
