// What the TV shows instead of a screen that crashed while drawing (the phone's ScreenError, in TV type,
// with Try again focused). Reported like the phone's.
import { reloadAppAsync } from 'expo';
import type { ErrorBoundaryProps } from 'expo-router';
import { useEffect } from 'react';
import { View } from 'react-native';
import { reportError } from '../../lib/crashLog';
import { colors } from '../../lib/theme';
import { TvButton } from './Focus';
import { TvMessage } from './States';

export function TvScreenError({ error, retry }: ErrorBoundaryProps) {
  useEffect(() => {
    reportError(error, 'render');
  }, [error]);
  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <TvMessage title="Something went wrong" detail="This screen hit a problem. Try again, or press Back and carry on. If it keeps happening, restart the app.">
        <TvButton title="Try again" preferred onPress={retry} />
        <TvButton title="Restart app" icon="refresh" onPress={() => void reloadAppAsync('Restart app (screen error)').catch(() => undefined)} />
      </TvMessage>
    </View>
  );
}
