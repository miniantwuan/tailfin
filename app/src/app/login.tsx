import { APP_NAME } from '../lib/brand';
import { useState } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Button, TextButton, TextField } from '../components/ui';
import { AddressError, discoverServers, sameAddress, TWUANFLIX_PREFIX, type ServerAddresses } from '../lib/address';
import { JellyfinError, login, normalizeUrl } from '../lib/jellyfin';
import { DEFAULT_SERVER } from '../lib/servers';
import { useSession } from '../lib/session';
import { colors, readableColumn, space, type } from '../lib/theme';

export default function Login() {
  const [server, setServer] = useState(DEFAULT_SERVER);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  // With a built-in address, the address field stays hidden unless someone asks for it.
  const [showServer, setShowServer] = useState(!DEFAULT_SERVER);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true);
    setError(null);
    const builtIn = !!DEFAULT_SERVER && sameAddress(server, DEFAULT_SERVER);
    const cantConnect = builtIn
      ? `Couldn't connect to ${APP_NAME}. Check your internet connection. If that's fine, the server may be down, so try again later.`
      : "Couldn't reach a server at that address. Check it and try again (include the port if it has one, like :8096).";
    try {
      // Which Jellyfin and Twuanflix server sit behind the address (lib/address.ts).
      let found: ServerAddresses;
      try {
        found = await discoverServers(server);
      } catch (err) {
        if (err instanceof AddressError && err.kind === 'noJellyfinUrl')
          setError(`Found the ${APP_NAME} server, but it isn't set up to show where Jellyfin is. Ask whoever set up ${APP_NAME} for you to set JELLYFIN_PUBLIC_URL.`);
        else setError(cantConnect);
        return;
      }
      // The built-in server is half down right now (Jellyfin answers, Twuanflix doesn't): sign in anyway with
      // its usual Twuanflix address, so search and mixes show a "try again" error and recover by themselves.
      if (builtIn && !found.twuanflixUrl) found = { ...found, twuanflixUrl: normalizeUrl(DEFAULT_SERVER) + TWUANFLIX_PREFIX };
      const result = await login(found.jellyfinUrl, username.trim(), password);
      await useSession.getState().signIn({ ...result, twuanflixUrl: found.twuanflixUrl });
    } catch (err) {
      if (err instanceof JellyfinError && err.status === 401) setError('Wrong username or password.');
      else if (err instanceof JellyfinError && err.status === 403) setError(`This account can't sign in right now. Ask whoever set up ${APP_NAME} for you.`);
      else setError(cantConnect);
    } finally {
      setBusy(false);
    }
  };

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.bg }}>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView contentContainerStyle={[styles.container, readableColumn]} keyboardShouldPersistTaps="handled">
          <Text style={styles.logo} accessibilityRole="header">
            {APP_NAME}
          </Text>
          <Text style={[type.label, { marginBottom: space.xxl }]}>Sign in with your Jellyfin account</Text>

          {showServer && (
            <Field
              label="Server address"
              hint="The address you were given, or your Jellyfin server's."
              value={server}
              onChangeText={setServer}
              placeholder="https://myserver.example.com"
              keyboardType="url"
              autoCapitalize="none"
              autoCorrect={false}
            />
          )}
          <Field label="Username" value={username} onChangeText={setUsername} textContentType="username" autoComplete="username" />
          <Field
            label="Password"
            value={password}
            onChangeText={setPassword}
            secureTextEntry
            textContentType="password"
            autoComplete="password"
            returnKeyType="go"
            onSubmitEditing={() => server && username && !busy && submit()}
          />

          {error && (
            <Text style={styles.error} accessibilityRole="alert" accessibilityLiveRegion="polite">
              {error}
            </Text>
          )}

          <Button title="Sign in" onPress={submit} loading={busy} disabled={!server || !username} style={{ marginTop: space.lg }} />
          {!showServer && (
            <View style={styles.other}>
              <TextButton title="Use a different server" onPress={() => setShowServer(true)} />
            </View>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

function Field(props: React.ComponentProps<typeof TextField> & { label: string }) {
  return <TextField containerStyle={{ marginBottom: space.lg }} {...props} />;
}

const styles = StyleSheet.create({
  container: { padding: space.xl, paddingTop: space.xxl },
  // DESIGN.md §2 "Login title": the app name in type.title, no one-off wordmark.
  logo: { ...type.title, marginBottom: space.xs },
  error: { ...type.body, color: colors.danger, marginTop: space.sm },
  other: { alignItems: 'center', marginTop: space.xl },
});

// If this screen crashes, show a fallback here instead of losing the whole app.
export { RootErrorBoundary as ErrorBoundary } from '../components/ScreenError';
