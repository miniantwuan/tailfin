// Settings › Streaming quality and Settings › Downloads › Song quality: one pick-one list each.
import { useLocalSearchParams } from 'expo-router';
import { ScrollView, Text, View } from 'react-native';
import { RadioRow } from '../components/ui';
import { QUALITY_OPTIONS, useSettings } from '../lib/settings';
import { readableColumn, space, type } from '../lib/theme';

export default function SettingsQuality() {
  const download = useLocalSearchParams<{ kind?: string }>().kind === 'download';
  const key = download ? 'downloadBitrate' : 'maxBitrate';
  const current = useSettings((s) => s[key]);
  const title = download ? 'Song download quality' : 'Streaming quality';
  return (
    <ScrollView contentContainerStyle={[{ padding: space.lg }, readableColumn]}>
      <Text style={[type.label, { marginBottom: space.sm }]}>
        {download
          ? 'Original files sound best but take the most space. Applies to songs downloaded after you change it.'
          : 'Lower quality saves mobile data. Applies to songs queued after you change it.'}
      </Text>
      <View accessibilityRole="radiogroup" accessibilityLabel={title}>
        {QUALITY_OPTIONS.map((o) => (
          <RadioRow key={o.value} label={o.label} checked={current === o.value} onPress={() => useSettings.getState().set({ [key]: o.value })} />
        ))}
      </View>
    </ScrollView>
  );
}

export { ErrorBoundary } from '../components/ScreenError';
