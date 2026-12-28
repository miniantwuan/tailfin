// Settings › Server: the address of the server that takes requests (search beyond the library, requests).
import { useState } from 'react';
import { Alert, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Button, TextField } from '../components/ui';
import { APP_NAME } from '../lib/brand';
import { normalizeUrl } from '../lib/jellyfin';
import { useSession } from '../lib/session';
import { colors, readableColumn, space, type } from '../lib/theme';
import { checkTwuanflixServer } from '../lib/twuanflix';

export default function SettingsServer() {
  const session = useSession((s) => s.session);
  const [address, setAddress] = useState(session?.twuanflixUrl ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  const save = async () => {
    const trimmed = address.trim();
    setError(undefined);
    if (!trimmed) {
      await useSession.getState().update({ twuanflixUrl: undefined });
      return Alert.alert('Removed', `Your library still plays. Requests, mixes, the DJ, music taste and Report a problem need a ${APP_NAME} server.`);
    }
    setSaving(true);
    const url = normalizeUrl(trimmed);
    const ok = await checkTwuanflixServer(url).catch(() => false);
    setSaving(false);
    // A failed save is said under the field, where the address can be fixed (DESIGN.md §2 "Settings", Server).
    if (!ok) return setError(`No ${APP_NAME} server answered at ${url}. Check the address and try again.`);
    await useSession.getState().update({ twuanflixUrl: url });
    setAddress(url);
    Alert.alert('Connected', 'Search and requests are ready.');
  };

  return (
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={[{ padding: space.lg, gap: space.lg }, readableColumn]}>
      <View>
        <TextField
          hint="Needed for requesting new music, movies and shows."
          value={address}
          onChangeText={(t) => {
            setAddress(t);
            setError(undefined);
          }}
          placeholder="http://192.168.1.10:8787"
          keyboardType="url"
          accessibilityLabel={`${APP_NAME} server address`}
        />
        {error && (
          <Text style={styles.error} accessibilityRole="alert" accessibilityLiveRegion="polite">
            {error}
          </Text>
        )}
      </View>
      <Button title="Save" onPress={save} loading={saving} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  error: { ...type.body, color: colors.danger, marginTop: space.sm },
});

export { ErrorBoundary } from '../components/ScreenError';
