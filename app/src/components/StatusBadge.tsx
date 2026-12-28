// The one way a request status shows, wherever it shows (DESIGN.md §2): Requests, Search rows,
// the request page and the requestable artist page.
import { Ionicons } from './Icon';
import { StyleSheet, Text, View, type ViewStyle } from 'react-native';
import { STATUS_LABELS, withProgress } from '../lib/statusLabels';
import { colors, radius, space, type } from '../lib/theme';
import type { IconName } from './ui';

// Only Ready gets the tick; things still on their way get a clock (DESIGN.md §5).
const READY = new Set(['available', 'completed']);
const IN_PROGRESS = new Set(['pending', 'approved', 'searching', 'downloading', 'partial']);

/** `status` is a key from statusLabels (e.g. "pending", "available"), never a display word. */
export function StatusBadge({ status, progress, style }: { status: string; progress?: number; style?: ViewStyle }) {
  const s = STATUS_LABELS[status] ?? { label: status, color: colors.textDim };
  const text = withProgress(s.label, progress);
  const icon: IconName | null = READY.has(status) ? 'checkmark-circle' : IN_PROGRESS.has(status) ? 'time-outline' : null;
  return (
    <View style={[styles.badge, { borderColor: s.color }, style]} accessible accessibilityLabel={text}>
      {icon && <Ionicons name={icon} size={type.small.fontSize + 2} color={s.color} />}
      <Text style={[type.small, { color: s.color, fontWeight: '700' }]}>{text}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.xs,
    borderWidth: 1,
    borderRadius: radius.pill,
    paddingHorizontal: space.sm,
    paddingVertical: space.xs / 2,
  },
});
