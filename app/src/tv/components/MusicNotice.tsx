// The TV's message where the phone shows an Alert (couldn't start playback, nothing to play): one line in
// a `surface` box at the bottom of the screen, inside tvSafe, wherever focus is. It takes no focus, is
// announced to screen readers (by `notice`), and goes away by itself.
import { StyleSheet, Text, View } from 'react-native';
import { colors, radius, space, tvSafe, tvType } from '../../lib/theme';
import { useMusicNotice } from '../lib/music';

export function MusicNotice() {
  const text = useMusicNotice((s) => s.text);
  if (!text) return null;
  return (
    <View style={styles.wrap} pointerEvents="none">
      <View style={styles.box}>
        <Text style={tvType.body}>{text}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { position: 'absolute', left: tvSafe.horizontal, right: tvSafe.horizontal, bottom: tvSafe.vertical, alignItems: 'center' },
  box: { maxWidth: 640, backgroundColor: colors.surface, borderColor: colors.border, borderWidth: 1, borderRadius: radius.md, paddingHorizontal: space.lg, paddingVertical: space.md },
});
