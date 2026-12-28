// Settings › Help › Last problem: the last crash this phone recorded, to send on or clear.
import { router } from 'expo-router';
import { Alert, Platform, ScrollView, Share, StyleSheet, Text, View } from 'react-native';
import { Button, Message } from '../components/ui';
import { APP_NAME } from '../lib/brand';
import { clearCrashLog, useCrashLog, type CrashReport } from '../lib/crashLog';
import { colors, radius, readableColumn, space, type } from '../lib/theme';

export default function SettingsProblem() {
  const last = useCrashLog((s) => s.last);
  if (!last) return <Message icon="checkmark-circle-outline" title="Nothing to show" detail={`${APP_NAME} hasn't run into a problem on this phone.`} />;

  const clear = () =>
    Alert.alert('Clear this problem?', "You won't be able to send it afterwards.", [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Clear',
        style: 'destructive',
        onPress: () => {
          clearCrashLog();
          if (router.canGoBack()) router.back();
        },
      },
    ]);

  return (
    <ScrollView contentContainerStyle={[{ padding: space.lg, gap: space.md }, readableColumn]}>
      <Text style={type.label}>
        {last.sent
          ? `${APP_NAME} ran into a problem on ${formatWhen(last.at)}. It was reported automatically, so there's nothing you need to do.`
          : `${APP_NAME} ran into a problem on ${formatWhen(last.at)}. Tap Send to pass it on to the person who set up ${APP_NAME} for you.`}
      </Text>
      <Text selectable style={styles.crash}>
        {crashText(last)}
      </Text>
      <View style={{ flexDirection: 'row', gap: space.sm }}>
        {!last.sent && (
          <Button
            title="Send"
            variant="secondary"
            onPress={() =>
              Share.share({ message: `${APP_NAME} problem report\n\n${crashText(last)}` }).catch(() =>
                Alert.alert("Couldn't open sharing", 'Press and hold the text to copy it instead.'),
              )
            }
          />
        )}
        <Button title="Clear" variant="secondary" onPress={clear} />
      </View>
    </ScrollView>
  );
}

function formatWhen(iso: string) {
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** The error itself (the stack already starts with the message), then which build it happened on. */
function crashText(c: CrashReport) {
  // Some reports (cast failures) carry details in the stack instead: show the message above them then.
  const head = !c.stack ? c.message : c.message && !c.stack.startsWith(c.message) ? `${c.message}\n${c.stack}` : c.stack;
  return [head, '', c.fatal ? 'The app closed.' : null, `Build ${c.build}`].filter((l) => l !== null).join('\n');
}

const styles = StyleSheet.create({
  crash: {
    ...type.small,
    color: colors.textDim,
    fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }),
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    padding: space.md,
  },
});

export { ErrorBoundary } from '../components/ScreenError';
