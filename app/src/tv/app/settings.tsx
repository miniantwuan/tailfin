// Settings on the TV (v0.1): the Dolby/DTS switch (on by default), who's signed in and where, and Sign out.
// and Restart app (owner, 2026-12-19: a sure way out of a stuck screen without leaving the app).
// First landing: the first row (§9).
import { APP_NAME } from '../../lib/brand';
import { reloadAppAsync } from 'expo';
import * as Application from 'expo-application';
import { useQueryClient } from '@tanstack/react-query';
import { Alert, ScrollView, StyleSheet, Text, View } from 'react-native';
import { BUILD_COMMIT, logout } from '../../lib/jellyfin';
import { player } from '../../lib/player';
import { useSession } from '../../lib/session';
import { colors, space, tvSafe, tvType } from '../../lib/theme';
import { TvButton, TvRow } from '../components/Focus';
import { NavRow } from '../components/NavRow';
import { useTopLevelBack } from '../lib/nav';
import { useTvSettings } from '../lib/tvSettings';

export default function TvSettings() {
  useTopLevelBack('settings');
  const session = useSession((s) => s.session);
  const passthrough = useTvSettings((s) => s.passthrough);
  const qc = useQueryClient();

  const signOut = () =>
    Alert.alert('Sign out?', 'You can sign in again with a new code.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Sign out',
        style: 'destructive',
        onPress: async () => {
          // The music stops with the session (as on the phone).
          player.stop();
          await logout();
          await useSession.getState().signOut();
        },
      },
    ]);

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <NavRow current="settings" />
      <ScrollView contentContainerStyle={styles.page}>
        <Text style={styles.heading} accessibilityRole="header">
          Sound
        </Text>
        <Text style={[tvType.label, styles.explain]}>
          Turn this off if a film has no sound, or your TV isn&apos;t connected to a receiver or soundbar.
        </Text>
        <TvRow
          label="My TV or receiver plays Dolby/DTS"
          detail={
            passthrough
              ? 'Dolby and DTS sound goes to your TV or receiver as it is.'
              : 'Jellyfin turns Dolby and DTS sound into a format any TV can play. The picture isn’t touched.'
          }
          switchValue={passthrough}
          preferred
          onPress={() => {
            useTvSettings.getState().set({ passthrough: !passthrough });
            // Subtitles & audio lists depend on it (what plays as is and what Jellyfin converts).
            qc.removeQueries({ queryKey: ['tv-tracks'] });
          }}
        />

        <Text style={[styles.heading, { marginTop: space.xl }]} accessibilityRole="header">
          Account
        </Text>
        <View style={{ paddingHorizontal: space.lg, gap: space.xs }}>
          <Text style={tvType.body}>
            {session?.userName}
            {session?.isAdmin ? ' (admin)' : ''}
          </Text>
          <Text style={tvType.label}>{session?.jellyfinUrl}</Text>
        </View>
        <View style={{ flexDirection: 'row', marginTop: space.md, paddingHorizontal: space.lg }}>
          <TvButton title="Sign out" icon="log-out-outline" onPress={signOut} />
        </View>

        <Text style={[styles.heading, { marginTop: space.xl }]} accessibilityRole="header">
          App
        </Text>
        <Text style={[tvType.label, styles.explain]}>Something stuck or not loading? Restart {APP_NAME}. You stay signed in.</Text>
        <View style={{ flexDirection: 'row', paddingHorizontal: space.lg }}>
          <TvButton title="Restart app" icon="refresh" onPress={() => void reloadAppAsync('Restart app (Settings)').catch(() => undefined)} />
        </View>

        {Application.nativeApplicationVersion && Application.nativeBuildVersion ? (
          <Text style={[tvType.label, { marginTop: space.xxl, paddingHorizontal: space.lg }]}>
            {APP_NAME} {Application.nativeApplicationVersion} ({Application.nativeBuildVersion}){BUILD_COMMIT ? ` · ${BUILD_COMMIT}` : ''} on Android TV
          </Text>
        ) : null}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  page: { paddingHorizontal: tvSafe.horizontal - space.lg, paddingTop: space.xl, paddingBottom: tvSafe.vertical + space.xl, maxWidth: 720 },
  // Group headings: body, bold, in `text` (§9).
  heading: { ...tvType.body, fontWeight: '700', paddingHorizontal: space.lg, marginBottom: space.xs },
  explain: { paddingHorizontal: space.lg, marginBottom: space.sm },
});

export { TvScreenError as ErrorBoundary } from '../components/TvScreenError';
