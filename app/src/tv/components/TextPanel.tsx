// A description in full (DESIGN.md §9 "Layout": an overview that's cut off opens in full in a panel).
// Close holds focus; Up and Down scroll the words when they don't fit.
import { useRef } from 'react';
import { ScrollView, Text, View, type ScrollViewInstance } from 'react-native';
import { space, tvType } from '../../lib/theme';
import { useRemote } from '../lib/remote';
import { TvButton } from './Focus';
import { TvPanel } from './TvPanel';

const LINE = Math.round(tvType.body.fontSize * 1.5);
const STEP = LINE * 4;

export function TextPanel({ title, text, onClose }: { title: string; text: string; onClose: () => void }) {
  const scroll = useRef<ScrollViewInstance>(null);
  const y = useRef(0);
  const max = useRef(0);
  const box = useRef(0);
  useRemote(({ key, released, held }) => {
    if ((key !== 'up' && key !== 'down') || (held && released)) return;
    y.current = Math.max(0, Math.min(max.current, y.current + (key === 'down' ? STEP : -STEP)));
    scroll.current?.scrollTo({ y: y.current, animated: true });
  });
  return (
    <TvPanel title={title} onClose={onClose} width={480}>
      <ScrollView
        ref={scroll}
        style={{ marginTop: space.md, flex: 1 }}
        onLayout={(e) => (box.current = e.nativeEvent.layout.height)}
        onContentSizeChange={(_, h) => (max.current = Math.max(0, h - box.current))}
      >
        <Text style={[tvType.body, { lineHeight: LINE }]}>{text}</Text>
      </ScrollView>
      <View style={{ flexDirection: 'row', marginTop: space.lg }}>
        <TvButton title="Close" preferred onPress={onClose} />
      </View>
    </TvPanel>
  );
}
