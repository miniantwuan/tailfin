import { Ionicons } from './Icon';
import { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { sleepShort, useSleepTimer } from '../lib/sleepTimer';
import { colors, space, type } from '../lib/theme';

/** Now Playing: a small moon and the time left while a sleep timer is set (DESIGN.md §2). */
export function SleepBadge() {
  const timer = useSleepTimer();
  const [, tick] = useState(0);
  // Refresh the minutes shown.
  useEffect(() => {
    if (!timer.endsAt) return;
    const id = setInterval(() => tick((n) => n + 1), 15_000);
    return () => clearInterval(id);
  }, [timer.endsAt]);
  const label = sleepShort(timer);
  if (!label) return null;
  return (
    // Read as part of the Now Playing header's label.
    <View style={styles.row}>
      <Ionicons name="moon" size={12} color={colors.textDim} />
      <Text style={[type.small, { color: colors.textDim }]}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: space.xs, marginTop: space.xs },
});
