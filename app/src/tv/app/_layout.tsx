// Root of the Android TV app (EXPO_TV=1; app.config.js points expo-router here, so the phone's
// app/src/app/_layout.tsx, with its Cast bridge, portrait lock and downloads, never loads on the TV).
// Same session, Jellyfin client and query cache as the phone; TV screens in this folder only.
import { QueryClientProvider } from '@tanstack/react-query';
import { Redirect, Stack, usePathname, useSegments } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import { View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { installCrashLog, setCurrentScreen } from '../../lib/crashLog';
import { queryClient } from '../../lib/queryClient';
import { useSession } from '../../lib/session';
import { colors } from '../../lib/theme';
import { checkServerAddresses } from '../../lib/twuanflix';
import { TvLoading } from '../components/States';
import { useCastMusic } from '../lib/castMusic';
import { useCastArrivals } from '../lib/castPlay';
import { useTvSettings } from '../lib/tvSettings';

installCrashLog();

export default function TvRootLayout() {
  const ready = useSession((s) => s.ready);
  const signedIn = useSession((s) => Boolean(s.session));
  const segments = useSegments();
  const pathname = usePathname();
  useEffect(() => setCurrentScreen(`tv:${pathname}`), [pathname]);

  useEffect(() => {
    useSession.getState().hydrate();
    useTvSettings.getState().hydrate();
  }, []);

  useEffect(() => {
    if (!signedIn) queryClient.clear();
  }, [signedIn]);

  // A video cast from the phone's video player opens the player here (only in a build with a Cast app ID).
  useCastArrivals(ready, signedIn);
  // Music cast from the phone plays here too, on Now Playing.
  useCastMusic(ready, signedIn);

  // Signed in at an older address: move to the server's current one, as on the phone (lib/address.ts).
  useEffect(() => {
    if (ready && signedIn) void checkServerAddresses();
  }, [ready, signedIn]);

  if (!ready) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.bg }}>
        <TvLoading />
      </View>
    );
  }

  const onSignIn = segments[0] === 'sign-in';
  return (
    <SafeAreaProvider>
      <QueryClientProvider client={queryClient}>
        <StatusBar hidden />
        {!signedIn && !onSignIn && <Redirect href="/sign-in" />}
        {signedIn && onSignIn && <Redirect href="/" />}
        <View style={{ flex: 1, backgroundColor: colors.bg }}>
          <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.bg }, animation: 'fade' }}>
            <Stack.Screen name="index" />
            <Stack.Screen name="library" />
            <Stack.Screen name="watch" />
            <Stack.Screen name="album/[id]" />
            <Stack.Screen name="artist/[id]" />
            <Stack.Screen name="playlist/[id]" />
            <Stack.Screen name="mix/[id]" />
            <Stack.Screen name="genre/[id]" />
            <Stack.Screen name="now-playing" />
            <Stack.Screen name="search" />
            <Stack.Screen name="browse" />
            <Stack.Screen name="settings" />
            <Stack.Screen name="sign-in" />
            <Stack.Screen name="movie/[id]" />
            <Stack.Screen name="show/[id]" />
            <Stack.Screen name="player" options={{ contentStyle: { backgroundColor: colors.black } }} />
          </Stack>
        </View>
      </QueryClientProvider>
    </SafeAreaProvider>
  );
}

export { TvScreenError as ErrorBoundary } from '../components/TvScreenError';
