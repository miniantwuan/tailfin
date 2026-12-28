import { Ionicons } from './Icon';
import { router } from 'expo-router';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { colors, radius, space, type } from '../lib/theme';

/**
 * The year that a "Your <year>" card is for right now: December shows this year, January 1–15 the
 * year just ended; otherwise none (DESIGN.md "Recap").
 */
export function recapCardYear(now = new Date()): number | undefined {
  if (now.getMonth() === 11) return now.getFullYear();
  if (now.getMonth() === 0 && now.getDate() <= 15) return now.getFullYear() - 1;
  return undefined;
}

/** "Your 2026" card under the title on Home (music) and Watch (movies & TV). Shows only in season. */
export function RecapCard({ kind }: { kind: 'music' | 'video' }) {
  const year = recapCardYear();
  if (!year) return null;
  const what = kind === 'music' ? 'Your year in music' : 'Your year in movies and TV';
  return (
    <Pressable
      onPress={() => router.push({ pathname: '/recap', params: { kind, year: String(year) } })}
      accessibilityRole="button"
      accessibilityLabel={`Your ${year}. ${what}`}
      style={({ pressed }) => [styles.card, pressed && { opacity: 0.8 }]}
    >
      <Ionicons name="stats-chart" size={28} color={colors.text} />
      <View style={{ flex: 1 }}>
        <Text style={type.heading}>Your {year}</Text>
        <Text style={type.label}>{what}</Text>
      </View>
      <Ionicons name="chevron-forward" size={20} color={colors.textDim} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    marginHorizontal: space.lg,
    marginTop: space.lg,
    padding: space.lg,
    borderRadius: radius.md,
    backgroundColor: colors.surface,
  },
});
