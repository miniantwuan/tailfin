// What people see instead of a screen that crashed while drawing.
//
// Every screen re-exports `ErrorBoundary` from here, so only that screen is replaced: the
// header's Back button, the tabs and the mini player keep working. The root layout uses
// `RootErrorBoundary` as a last resort, when nothing else is left on screen.
import { APP_NAME } from '../lib/brand';
import type { ErrorBoundaryProps } from 'expo-router';
import { useEffect } from 'react';
import { View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { reportError } from '../lib/crashLog';
import { colors } from '../lib/theme';
import { Button, Message } from './ui';

function Fallback({ error, retry, detail }: ErrorBoundaryProps & { detail: string }) {
  useEffect(() => {
    reportError(error, 'render');
  }, [error]);
  return (
    <Message
      title="Something went wrong"
      detail={detail}
      action={<Button title="Try again" variant="secondary" onPress={retry} />}
    />
  );
}

export function ErrorBoundary(props: ErrorBoundaryProps) {
  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <Fallback {...props} detail="This screen hit a problem. Try again, or leave this screen and carry on." />
    </View>
  );
}

export function RootErrorBoundary(props: ErrorBoundaryProps) {
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.bg }}>
      <Fallback {...props} detail={`${APP_NAME} hit a problem. Try again, or close ${APP_NAME} and open it again if it keeps happening.`} />
    </SafeAreaView>
  );
}
