// Settings (DESIGN.md §2 "Settings"): who's signed in, then groups of rows. Anything with more than an
// on/off choice opens its own small screen, so this one stays a short list.
import { router } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import * as Application from 'expo-application';
import { Alert, Linking, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Artwork, SettingsGroup, SettingsRow, SettingsSwitchRow } from '../components/ui';
import { APP_NAME, PRIVACY_URL } from '../lib/brand';
import { useCrashLog } from '../lib/crashLog';
import { useCanDownload } from '../lib/downloads';
import { BUILD_COMMIT, CLIENT_VERSION, logout } from '../lib/jellyfin';
import { useMyPicture } from '../lib/menu';
import { player } from '../lib/player';
import { useSession } from '../lib/session';
import { QUALITY_OPTIONS, useSettings } from '../lib/settings';
import { readableColumn, space, type } from '../lib/theme';
import { twuanflix } from '../lib/twuanflix';
import { useVideoDownloads, videoDownloads } from '../lib/videoDownloads';
import { notesFor } from '../lib/whatsNew';

const PICTURE = 56;
/** "Original (lossless when available)" is too long beside a label: the part before the bracket. */
const qualityLabel = (value: number) => (QUALITY_OPTIONS.find((o) => o.value === value)?.label ?? '').replace(/ \(.*\)$/, '');
/** The address without "http://", so more of it fits on the row. */
const shortAddress = (url?: string) => (url ?? '').replace(/^https?:\/\//, '').replace(/\/$/, '');

export default function Settings() {
  const session = useSession((s) => s.session);
  const picture = useMyPicture();
  const maxBitrate = useSettings((s) => s.maxBitrate);
  const downloadBitrate = useSettings((s) => s.downloadBitrate);
  const keepPlaying = useSettings((s) => s.keepPlaying);
  const canDl = useCanDownload();
  const allowMobileData = useVideoDownloads((s) => s.allowMobileData);
  const lastCrash = useCrashLog((s) => s.last);
  // Invites (admins) and Send feedback show only when the server has them turned on.
  const me = useQuery({ queryKey: ['twuanflix', 'me'], queryFn: twuanflix.me, enabled: Boolean(session?.twuanflixUrl) });
  const version = Application.nativeApplicationVersion ?? CLIENT_VERSION;

  const signOut = () =>
    Alert.alert('Sign out?', undefined, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Sign out',
        style: 'destructive',
        onPress: async () => {
          player.stop();
          await logout();
          await useSession.getState().signOut();
        },
      },
    ]);

  return (
    <ScrollView contentContainerStyle={[styles.page, readableColumn]}>
      <View style={styles.who} accessible accessibilityLabel={[session?.userName, session?.isAdmin ? 'admin' : null, session?.jellyfinUrl ? `signed in to ${shortAddress(session.jellyfinUrl)}` : null].filter(Boolean).join(', ')}>
        <Artwork uri={picture} size={PICTURE} rounded placeholderIcon="person" />
        <View style={{ flex: 1 }}>
          <Text style={type.heading} numberOfLines={1}>
            {session?.userName}
          </Text>
          <Text style={type.label} numberOfLines={1}>
            {session?.isAdmin ? 'Admin · ' : ''}
            {shortAddress(session?.jellyfinUrl)}
          </Text>
        </View>
      </View>

      <SettingsGroup title="Playback" note="When an album, playlist or song ends, similar songs play next.">
        <SettingsRow label="Streaming quality" value={qualityLabel(maxBitrate)} onPress={() => router.push({ pathname: '/settings-quality', params: { kind: 'streaming' } })} />
        <SettingsSwitchRow label="Keep music playing" value={keepPlaying} onChange={(v) => useSettings.getState().set({ keepPlaying: v })} />
      </SettingsGroup>

      {canDl ? (
        <SettingsGroup title="Downloads" note="Movies and episodes are large, so they download over Wi-Fi unless you turn this on.">
          <SettingsRow label="Song quality" value={qualityLabel(downloadBitrate)} onPress={() => router.push({ pathname: '/settings-quality', params: { kind: 'download' } })} />
          <SettingsSwitchRow
            label="Download videos over mobile data"
            value={allowMobileData}
            onChange={(v) =>
              Promise.resolve()
                .then(() => videoDownloads.setAllowMobileData(v))
                .catch(() => Alert.alert("Couldn't change that", 'Try again in a moment.'))
            }
          />
        </SettingsGroup>
      ) : null}

      <SettingsGroup title="TVs and people">
        <SettingsRow label="Sign in on a TV" onPress={() => router.push('/sign-in-tv')} />
        {session?.isAdmin && me.data?.features.invites ? <SettingsRow label="Invites" onPress={() => router.push('/invites')} /> : null}
      </SettingsGroup>

      <SettingsGroup title="Server">
        <SettingsRow label={`${APP_NAME} server`} value={shortAddress(session?.twuanflixUrl) || 'Not set'} onPress={() => router.push('/settings-server')} />
      </SettingsGroup>

      <SettingsGroup title="Help">
        {me.data?.features.feedback ? <SettingsRow label="Send feedback" onPress={() => router.push('/feedback')} /> : null}
        {notesFor(version) ? <SettingsRow label="What’s new" onPress={() => router.push('/whats-new')} /> : null}
        {lastCrash ? <SettingsRow label="Last problem" value={lastCrash.sent ? 'Reported' : 'Not sent'} onPress={() => router.push('/settings-problem')} /> : null}
        <SettingsRow
          label="Privacy policy"
          external
          onPress={() => Linking.openURL(PRIVACY_URL).catch(() => Alert.alert("Couldn't open the page", `Go to ${PRIVACY_URL} in your browser.`))}
        />
      </SettingsGroup>

      <SettingsGroup>
        <SettingsRow label="Sign out" danger onPress={signOut} />
      </SettingsGroup>

      <Text style={[type.small, { textAlign: 'center' }]}>{versionLabel(version)}</Text>
    </ScrollView>
  );
}

/** "Tailfin 0.9.0 · Build 12 · abc1234", so testers can tell whether they have the latest build. */
function versionLabel(version: string) {
  const build = Application.nativeBuildVersion;
  return [`${APP_NAME} ${version}`, build ? `Build ${build}` : null, BUILD_COMMIT ?? null].filter(Boolean).join(' · ');
}

const styles = StyleSheet.create({
  page: { padding: space.lg, gap: space.xl },
  who: { flexDirection: 'row', alignItems: 'center', gap: space.md },
});

// If this screen crashes, show a fallback here instead of losing the whole app.
export { ErrorBoundary } from '../components/ScreenError';
