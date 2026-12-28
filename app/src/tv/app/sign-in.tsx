// Signing in on the TV (DESIGN.md §9 "Sign in", docs/TV-APP.md §7): the server address (built in and
// pre-filled, like the phone's), then a Jellyfin Quick Connect code approved from the phone or Jellyfin.
// A password with the on-screen keyboard is the fallback. The session is stored exactly like the phone's.
import { APP_NAME } from '../../lib/brand';
import { useEffect, useRef, useState } from 'react';
import { BackHandler, ScrollView, StyleSheet, Text, View, type TextInputInstance } from 'react-native';
import { AddressError, discoverServers, sameAddress, TWUANFLIX_PREFIX, type ServerAddresses } from '../../lib/address';
import { JellyfinError, login, normalizeUrl, quickConnect, QuickConnectError } from '../../lib/jellyfin';
import { DEFAULT_SERVER } from '../../lib/servers';
import { useSession, type Session } from '../../lib/session';
import { colors, space, tvSafe, tvType } from '../../lib/theme';
import { TvButton } from '../components/Focus';
import { TvLoading } from '../components/States';
import { TvTextField } from '../components/TvTextField';

type Step =
  | { kind: 'address' }
  | { kind: 'starting'; found: ServerAddresses }
  | { kind: 'code'; found: ServerAddresses; code: string; secret: string }
  | { kind: 'expired'; found: ServerAddresses }
  | { kind: 'off'; found: ServerAddresses }
  | { kind: 'password'; found: ServerAddresses };

/** "123 456": easier to read across a room and to type on a phone. */
const spaced = (code: string) => (code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code);

export default function SignIn() {
  const [server, setServer] = useState(DEFAULT_SERVER);
  const [step, setStep] = useState<Step>({ kind: 'address' });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const finish = async (result: Omit<Session, 'twuanflixUrl'>, found: ServerAddresses) => {
    await useSession.getState().signIn({ ...result, twuanflixUrl: found.twuanflixUrl });
  };

  // Back steps back through the sign-in, then leaves the app from the address (the start screen here).
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (step.kind === 'address') return false;
      setError(null);
      setStep({ kind: 'address' });
      return true;
    });
    return () => sub.remove();
  }, [step]);

  const builtIn = !!DEFAULT_SERVER && sameAddress(server, DEFAULT_SERVER);
  const cantConnect = builtIn
    ? `Couldn't connect to ${APP_NAME}. Check the TV's internet connection. If that's fine, the server may be down, so try again later.`
    : "Couldn't reach a server at that address. Check it and try again (include the port if it has one, like :8096).";

  /** Address → which Jellyfin and Twuanflix server → a Quick Connect code (or why not). */
  const start = async (foundAlready?: ServerAddresses) => {
    setBusy(true);
    setError(null);
    try {
      let found = foundAlready;
      if (!found) {
        try {
          found = await discoverServers(server);
        } catch (err) {
          if (err instanceof AddressError && err.kind === 'noJellyfinUrl')
            setError(`Found the ${APP_NAME} server, but it isn't set up to show where Jellyfin is. Ask whoever set up ${APP_NAME} for you to set JELLYFIN_PUBLIC_URL.`);
          else setError(cantConnect);
          return;
        }
        // Same as the phone: the built-in server half down still signs in with its usual Twuanflix address.
        if (builtIn && !found.twuanflixUrl) found = { ...found, twuanflixUrl: normalizeUrl(DEFAULT_SERVER) + TWUANFLIX_PREFIX };
      }
      setStep({ kind: 'starting', found });
      const on = await quickConnect.enabled(found.jellyfinUrl).catch(() => true); // an older server may not answer; try anyway
      if (!on) return setStep({ kind: 'off', found });
      const req = await quickConnect.initiate(found.jellyfinUrl);
      setStep({ kind: 'code', found, code: req.code, secret: req.secret });
    } catch (err) {
      if (err instanceof QuickConnectError && err.reason === 'disabled' && foundAlready) setStep({ kind: 'off', found: foundAlready });
      else {
        setError(cantConnect);
        setStep({ kind: 'address' });
      }
    } finally {
      setBusy(false);
    }
  };

  // While the code shows: wait for it to be approved, then sign in.
  const code = step.kind === 'code' ? step : null;
  useEffect(() => {
    if (!code) return;
    const abort = new AbortController();
    quickConnect
      .waitForSignIn(code.found.jellyfinUrl, { secret: code.secret }, { signal: abort.signal })
      .then((result) => finish(result, code.found))
      .catch((err) => {
        if (abort.signal.aborted) return;
        if (err instanceof QuickConnectError && err.reason === 'disabled') setStep({ kind: 'off', found: code.found });
        else setStep({ kind: 'expired', found: code.found });
      });
    return () => abort.abort();
  }, [code?.secret]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={styles.page}>
      <Text style={tvType.title} accessibilityRole="header">
        {APP_NAME}
      </Text>
      <Text style={[tvType.label, { marginTop: space.xs, marginBottom: space.xl }]}>Sign in with your Jellyfin account</Text>

      {step.kind === 'address' ? (
        <View style={styles.column}>
          <TvTextField
            label="Server address"
            hint="The address you were given, or your Jellyfin server's."
            value={server}
            onChangeText={setServer}
            placeholder="https://myserver.example.com"
            keyboardType="url"
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="go"
            onSubmitEditing={() => server && !busy && start()}
          />
          {error ? <ErrorLine text={error} /> : null}
          <View style={styles.buttons}>
            <TvButton title="Continue" variant="primary" preferred loading={busy} disabled={!server.trim()} onPress={() => start()} />
          </View>
        </View>
      ) : step.kind === 'starting' ? (
        <View style={{ height: 200 }}>
          <TvLoading label="Getting a sign-in code" />
        </View>
      ) : step.kind === 'code' ? (
        <View style={styles.column}>
          <Text style={tvType.code} accessibilityLabel={`Code ${step.code.split('').join(' ')}`}>
            {spaced(step.code)}
          </Text>
          <Text style={[tvType.body, { marginTop: space.md }]}>On your phone, open {APP_NAME}, go to Settings, choose Sign in on a TV, and type this code.</Text>
          <Text style={[tvType.label, { marginTop: space.xs }]}>Waiting for the code to be approved…</Text>
          <View style={styles.buttons}>
            <TvButton title="Sign in with a password" preferred onPress={() => setStep({ kind: 'password', found: step.found })} />
          </View>
        </View>
      ) : step.kind === 'expired' ? (
        <View style={styles.column}>
          <Text style={tvType.heading} accessibilityRole="alert">
            This code has expired
          </Text>
          <View style={styles.buttons}>
            <TvButton title="Get a new code" variant="primary" preferred loading={busy} onPress={() => start(step.found)} />
            <TvButton title="Sign in with a password" onPress={() => setStep({ kind: 'password', found: step.found })} />
          </View>
        </View>
      ) : step.kind === 'off' ? (
        <View style={styles.column}>
          <Text style={tvType.heading} accessibilityRole="alert">
            Quick Connect is turned off on this server
          </Text>
          <Text style={[tvType.body, { marginTop: space.sm, color: colors.textDim }]}>
            Sign in with your password instead, or ask whoever runs your Jellyfin server to turn Quick Connect on.
          </Text>
          <View style={styles.buttons}>
            <TvButton title="Sign in with a password" variant="primary" preferred onPress={() => setStep({ kind: 'password', found: step.found })} />
          </View>
        </View>
      ) : (
        <PasswordForm found={step.found} cantConnect={cantConnect} onSignedIn={finish} />
      )}
    </ScrollView>
  );
}

function PasswordForm({ found, cantConnect, onSignedIn }: { found: ServerAddresses; cantConnect: string; onSignedIn: (r: Omit<Session, 'twuanflixUrl'>, f: ServerAddresses) => Promise<void> }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const passwordRef = useRef<TextInputInstance>(null);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await onSignedIn(await login(found.jellyfinUrl, username.trim(), password), found);
    } catch (err) {
      // The phone's words (app/login.tsx).
      if (err instanceof JellyfinError && err.status === 401) setError('Wrong username or password.');
      else if (err instanceof JellyfinError && err.status === 403) setError(`This account can't sign in right now. Ask whoever set up ${APP_NAME} for you.`);
      else setError(cantConnect);
    } finally {
      setBusy(false);
    }
  };
  return (
    <View style={[styles.column, { gap: space.lg }]}>
      <TvTextField
        label="Username"
        preferred
        value={username}
        onChangeText={setUsername}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="next"
        onSubmitEditing={() => passwordRef.current?.focus()}
      />
      <TvTextField
        ref={passwordRef}
        label="Password"
        value={password}
        onChangeText={setPassword}
        secureTextEntry
        returnKeyType="go"
        onSubmitEditing={() => username && !busy && submit()}
      />
      {error ? <ErrorLine text={error} /> : null}
      <View style={styles.buttons}>
        <TvButton title="Sign in" variant="primary" loading={busy} disabled={!username.trim()} onPress={submit} />
      </View>
    </View>
  );
}

function ErrorLine({ text }: { text: string }) {
  return (
    <Text style={[tvType.body, { color: colors.danger, marginTop: space.sm }]} accessibilityRole="alert" accessibilityLiveRegion="polite">
      {text}
    </Text>
  );
}

const styles = StyleSheet.create({
  page: { paddingHorizontal: tvSafe.horizontal * 2, paddingVertical: tvSafe.vertical * 2, flexGrow: 1, justifyContent: 'center' },
  column: { maxWidth: 560 },
  buttons: { flexDirection: 'row', flexWrap: 'wrap', gap: space.md, marginTop: space.xl },
});

export { TvScreenError as ErrorBoundary } from '../components/TvScreenError';
