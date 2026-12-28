// The nav row at the top of every top-level screen (DESIGN.md §9 "Layout"): the phone's tabs, in order,
// each section added only when it works. The current one in `text` with a 2 dp underline, the others in
// `textDim`; the focused one filled with `text` (the focus look of buttons).
import { useEffect, useRef } from 'react';
import { Pressable, StyleSheet, Text, View, type HostInstance } from 'react-native';
import { colors, radius, space, tvSafe, tvType } from '../../lib/theme';
import { requestFocus } from '../lib/focus';
import { goToSection, SECTIONS, useNav, type SectionKey } from '../lib/nav';
import { useFocused } from './Focus';
import { NowPlayingChip } from './NowPlayingChip';

export function NavRow({ current }: { current: SectionKey }) {
  const currentRef = useRef<HostInstance>(null);
  useEffect(() => {
    useNav.setState({ focusNav: () => requestFocus(currentRef.current), navFocused: false });
    return () => useNav.setState({ focusNav: null, navFocused: false });
  }, []);
  return (
    <View style={styles.row} accessibilityRole="tablist">
      {SECTIONS.map((s) => (
        <NavItem key={s.key} label={s.label} active={s.key === current} ref={s.key === current ? currentRef : undefined} onPress={() => s.key !== current && goToSection(s.key)} />
      ))}
      {/* The song that's playing, at the right end; part of the nav for Back (it never sends focus into the content). */}
      <View style={{ flex: 1, alignItems: 'flex-end', paddingRight: space.lg }}>
        <NowPlayingChip onFocus={() => useNav.setState({ navFocused: true })} onBlur={() => useNav.setState({ navFocused: false })} />
      </View>
    </View>
  );
}

function NavItem({ label, active, onPress, ref }: { label: string; active: boolean; onPress: () => void; ref?: React.Ref<HostInstance> }) {
  const f = useFocused();
  return (
    <Pressable android_disableSound
      ref={ref}
      onPress={onPress}
      onFocus={() => {
        f.onFocus();
        useNav.setState({ navFocused: true });
      }}
      onBlur={() => {
        f.onBlur();
        useNav.setState({ navFocused: false });
      }}
      accessibilityRole="tab"
      accessibilityLabel={label}
      accessibilityState={{ selected: active }}
      style={[styles.item, f.focused && { backgroundColor: colors.text }]}
    >
      <Text style={[tvType.body, { fontWeight: '600', color: f.focused ? colors.bg : active ? colors.text : colors.textDim }]}>{label}</Text>
      <View style={[styles.underline, { backgroundColor: active ? (f.focused ? colors.bg : colors.text) : 'transparent' }]} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', gap: space.sm, paddingHorizontal: tvSafe.horizontal - space.lg, paddingTop: tvSafe.vertical },
  item: { minHeight: 48, paddingHorizontal: space.lg, justifyContent: 'center', alignItems: 'center', borderRadius: radius.pill },
  underline: { height: 2, alignSelf: 'stretch', marginTop: space.xs, borderRadius: 1 },
});
