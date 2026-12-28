import * as Haptics from 'expo-haptics';
import { router } from 'expo-router';
import { useState } from 'react';
import { AccessibilityInfo, ScrollView, StyleSheet, Text } from 'react-native';
import { Button, Message, TextField } from '../components/ui';
import { quickConnect, QuickConnectError } from '../lib/jellyfin';
import { colors, readableColumn, space, type } from '../lib/theme';

const CODE_LENGTH = 6;

/** What went wrong, in plain words (DESIGN.md §2 "Sign in on a TV"). Never the server's own text. */
function errorText(e: unknown) {
  const reason = e instanceof QuickConnectError ? e.reason : 'failed';
  if (reason === 'disabled') return 'Signing in with a code is turned off on this server. Ask whoever runs it to turn on Quick Connect in Jellyfin.';
  if (reason === 'expired') return "That code didn't work. Check the TV, or get a new code there.";
  return "Couldn't sign the TV in. Check your connection and try again.";
}

/**
 * Approve the Quick Connect code a TV shows, so the TV signs in as this person. Nothing changes on the
 * phone. Reached from Settings › Sign in on a TV.
 */
export default function SignInTvScreen() {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [done, setDone] = useState(false);
  const ready = code.length === CODE_LENGTH;

  const submit = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await quickConnect.authorize(code);
      succeed();
    } catch (e) {
      // Already approved (in Jellyfin, or a second tap): the TV is signing in all the same.
      if (e instanceof QuickConnectError && e.reason === 'already-approved') succeed();
      else setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const succeed = () => {
    setDone(true);
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
    AccessibilityInfo.announceForAccessibility('Your TV is signing in. It may take a few seconds.');
  };

  if (done) {
    return (
      <Message
        icon="checkmark-circle-outline"
        title="Your TV is signing in"
        detail="It may take a few seconds."
        action={<Button title="Done" onPress={() => router.back()} />}
      />
    );
  }

  return (
    <ScrollView contentContainerStyle={[styles.container, readableColumn]} keyboardShouldPersistTaps="handled">
      <TextField
        value={code}
        onChangeText={(t) => {
          setCode(t.replace(/\D/g, '').slice(0, CODE_LENGTH));
          setError(undefined);
        }}
        placeholder="6-digit code"
        accessibilityLabel="TV code"
        hint="The code on your TV"
        keyboardType="number-pad"
        // Not a code sent to this phone, so no SMS one-time-code suggestions.
        textContentType="none"
        autoComplete="off"
        maxLength={CODE_LENGTH}
        autoFocus
        returnKeyType="go"
        onSubmitEditing={submit}
      />
      {error && (
        <Text style={styles.error} accessibilityRole="alert" accessibilityLiveRegion="polite">
          {error}
        </Text>
      )}
      <Button title="Sign in the TV" onPress={submit} loading={busy} disabled={!ready} style={{ marginTop: space.lg }} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { padding: space.lg, paddingBottom: space.xxl },
  error: { ...type.body, color: colors.danger, marginTop: space.sm },
});

// If this screen crashes, show a fallback here instead of losing the whole app.
export { ErrorBoundary } from '../components/ScreenError';
