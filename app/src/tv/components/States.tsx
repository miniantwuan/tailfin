// Loading, empty and error states on the TV (DESIGN.md §4, §9 "States"): the phone's Message in TV type.
// `Loading` holds no focus (Back still works); a Message's first button takes focus.
import { Ionicons } from '@expo/vector-icons';
import { useEffect, useState, type ReactNode } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import type { IconName } from '../../components/ui';
import { colors, space, tvSafe, tvType } from '../../lib/theme';

// A spinner that flashes for a moment reads as a flicker: it only shows when loading takes this long.
const SPINNER_AFTER_MS = 350;

export function TvLoading({ label = 'Loading' }: { label?: string }) {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setLate(true), SPINNER_AFTER_MS);
    return () => clearTimeout(t);
  }, []);
  return (
    <View style={styles.center} accessibilityLabel={label} accessibilityRole="progressbar">
      {late ? <ActivityIndicator color={colors.accent} size="large" /> : null}
    </View>
  );
}

/** Title, plain-words detail, and actions (give the first one `preferred`). */
export function TvMessage({ icon = 'alert-circle-outline', title, detail, children }: { icon?: IconName; title: string; detail?: string; children?: ReactNode }) {
  return (
    <View style={styles.center}>
      <Ionicons name={icon} size={48} color={colors.textDim} accessible={false} />
      <Text style={[tvType.heading, styles.text, { marginTop: space.md }]} accessibilityRole="header">
        {title}
      </Text>
      {detail ? <Text style={[tvType.body, styles.text, { color: colors.textDim, marginTop: space.sm }]}>{detail}</Text> : null}
      {children ? <View style={styles.actions}>{children}</View> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: tvSafe.horizontal, paddingVertical: tvSafe.vertical },
  text: { textAlign: 'center', maxWidth: 560 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: space.md, marginTop: space.xl },
});
