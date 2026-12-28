import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View, type LayoutChangeEvent, type ScrollViewInstance } from 'react-native';
import { music } from '../lib/jellyfin';
import { player, usePlayer } from '../lib/player';
import { colors, space, touch, type } from '../lib/theme';
import { Button, Loading, Message, TextButton } from './ui';

/**
 * Lyrics in place of the artwork on Now Playing (DESIGN.md §2). Synced lyrics follow the song: the
 * current line is bright, it stays about a third from the top, and tapping a line jumps there.
 */
export function LyricsView({ trackId, onClose }: { trackId: string; onClose: () => void }) {
  const lyrics = useQuery({ queryKey: ['lyrics', trackId], queryFn: () => music.lyrics(trackId), staleTime: Infinity });
  const position = usePlayer((s) => s.position);
  const scroll = useRef<ScrollViewInstance>(null);
  const lineY = useRef<number[]>([]);
  const [height, setHeight] = useState(0);
  // Once the person scrolls by hand, stop following the song; follow again 5 s after they stop (or on a tap).
  const [following, setFollowing] = useState(true);
  const resume = useRef<ReturnType<typeof setTimeout>>(undefined);
  const resumeSoon = () => {
    clearTimeout(resume.current);
    resume.current = setTimeout(() => setFollowing(true), 5000);
  };
  useEffect(() => () => clearTimeout(resume.current), []);

  const data = lyrics.data;
  let current = -1;
  if (data?.synced) {
    for (let i = 0; i < data.lines.length; i++) if ((data.lines[i].start ?? Infinity) <= position + 0.2) current = i;
  }

  useEffect(() => {
    if (!following || current < 0 || !height) return;
    const y = lineY.current[current];
    if (y !== undefined) scroll.current?.scrollTo({ y: Math.max(0, y - height / 3), animated: true });
  }, [current, following, height]);

  if (lyrics.isLoading) return <Loading />;
  if (!data) {
    const back = <TextButton title="Show artwork" onPress={onClose} />;
    // Scrolls rather than spilling over the title row when the artwork area is short (small phones).
    return (
      <ScrollView style={{ alignSelf: 'stretch' }} contentContainerStyle={styles.state}>
        {lyrics.isError ? (
          <Message
            compact
            title="Couldn't load the lyrics"
            detail="Check your connection and try again."
            action={
              <View style={styles.actions}>
                <Button title="Try again" variant="secondary" loading={lyrics.isRefetching} onPress={() => lyrics.refetch()} />
                {back}
              </View>
            }
          />
        ) : (
          <Message compact title="No lyrics for this song" action={back} />
        )}
      </ScrollView>
    );
  }

  return (
    <View style={{ flex: 1, alignSelf: 'stretch' }} onLayout={(e: LayoutChangeEvent) => setHeight(e.nativeEvent.layout.height)}>
      <ScrollView
        ref={scroll}
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        onScrollBeginDrag={() => {
          clearTimeout(resume.current);
          setFollowing(false);
        }}
        onScrollEndDrag={resumeSoon}
        onMomentumScrollEnd={resumeSoon}
      >
        {data.lines.map((line, i) =>
          data.synced && line.start !== undefined ? (
            <Pressable
              key={i}
              onLayout={(e) => (lineY.current[i] = e.nativeEvent.layout.y)}
              onPress={() => {
                clearTimeout(resume.current);
                player.seek(line.start!);
                setFollowing(true);
              }}
              style={styles.line}
              accessibilityRole="button"
              accessibilityLabel={line.text || 'Instrumental'}
              accessibilityHint="Plays from this line"
            >
              <Text style={[styles.synced, i === current && styles.current]}>{line.text || '♪'}</Text>
            </Pressable>
          ) : (
            <Text key={i} style={styles.plain} onLayout={(e) => (lineY.current[i] = e.nativeEvent.layout.y)}>
              {line.text}
            </Text>
          ),
        )}
        <View style={styles.footer}>
          <TextButton title="Show artwork" onPress={onClose} />
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  actions: { alignItems: 'center', gap: space.md },
  state: { flexGrow: 1, justifyContent: 'center' },
  // No side padding: the player's gutter already lines the lyrics up with the song title.
  content: { paddingVertical: space.md },
  line: { minHeight: touch.min, justifyContent: 'center', paddingVertical: space.xs },
  synced: { ...type.heading, color: colors.textDim },
  current: { color: colors.text },
  plain: { ...type.body, minHeight: space.md },
  footer: { alignItems: 'center', paddingVertical: space.lg },
});
