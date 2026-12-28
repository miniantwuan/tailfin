import * as Haptics from 'expo-haptics';
import { memo, useEffect, useState } from 'react';
import { Alert, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import ReorderableList, { useReorderableDrag, type ReorderableListReorderEvent } from 'react-native-reorderable-list';
import { openTrackMenu } from '../components/TrackMenu';
import { Artwork, Button, IconButton, Message, TextButton } from '../components/ui';
import { player, usePlayer, type QueueEntry } from '../lib/player';
import { DJ_SOURCE, endDj, useDj } from '../lib/dj';
import { loadJson, saveJson } from '../lib/storage';
import { colors, space, type } from '../lib/theme';

const DRAG_TIP_KEY = 'twuanflix.queueDragTipSeen';
// The ••• icon (20pt) is centred in a 44pt box; this lines its right edge up with the 16pt gutter like other song lists.
const ROW_RIGHT_PADDING = space.lg - 12;

/**
 * What plays next. Tap a song to jump to it, press and hold to drag it somewhere else,
 * ••• for more (remove, go to album…). Only upcoming songs move: songs already played
 * stay put, so the current song never restarts.
 */
export default function Queue() {
  const queue = usePlayer((s) => s.queue);
  const index = usePlayer((s) => s.index);
  const shuffle = usePlayer((s) => s.shuffle);
  const dj = usePlayer((s) => s.source === DJ_SOURCE);
  // Dislikes left the DJ nothing to add (DESIGN.md "Everything left out").
  const djNothingLeft = useDj((s) => s.nothingLeft);
  const [showHistory, setShowHistory] = useState(false);
  // "Press and hold a song to move it", until the first time someone drags.
  const [showDragTip, setShowDragTip] = useState(false);
  useEffect(() => {
    loadJson<boolean>(DRAG_TIP_KEY).then((seen) => setShowDragTip(!seen));
  }, []);

  if (!queue.length) return <Message icon="list" title="Nothing queued" detail="Play an album or playlist, or long-press any song and choose “Add to queue”." />;

  const upcoming = queue.slice(index + 1);
  const history = showHistory ? queue.slice(0, index) : [];
  const current = queue[index];

  // The list holds only upcoming songs, so position 0 is the song right after the current one.
  const onReorder = ({ from, to }: ReorderableListReorderEvent) => {
    player.move(index + 1 + from, index + 1 + to);
    if (showDragTip) {
      setShowDragTip(false);
      saveJson(DRAG_TIP_KEY, true).catch(() => undefined);
    }
  };

  return (
    <ReorderableList
      data={upcoming}
      keyExtractor={(e) => e.uid}
      onReorder={onReorder}
      // Dragging a song to the top of a long queue (DJ, mixes) was slow and jumpy (owner, 2026-11-12):
      // a bigger scroll zone, faster scrolling, and smaller steps on iOS (the library's iOS default is 100 ms).
      autoscrollThreshold={0.2}
      autoscrollSpeedScale={2.5}
      autoscrollDelay={Platform.OS === 'ios' ? 30 : 0}
      renderItem={({ item, index: pos }) => (
        <UpcomingRow entry={item} queueIndex={index + 1 + pos} isFirst={pos === 0} isLast={pos === upcoming.length - 1} />
      )}
      ListHeaderComponent={
        <View>
          <View style={styles.header}>
            <Text style={type.label}>
              {upcoming.length} up next{shuffle ? ' · shuffled' : ''}
            </Text>
            <View style={{ flexDirection: 'row', gap: space.sm }}>
              {(upcoming.length > 1 || shuffle) && (
                <Button title={shuffle ? 'Unshuffle' : 'Shuffle'} icon="shuffle" variant="secondary" onPress={player.toggleShuffle} />
              )}
              <Button
                title="Clear"
                icon="trash-outline"
                variant="secondary"
                disabled={!upcoming.length && !dj}
                onPress={() =>
                  Alert.alert('Clear up next?', dj ? 'The current song keeps playing, then the DJ stops.' : 'The current song keeps playing.', [
                    { text: 'Cancel', style: 'cancel' },
                    {
                      text: 'Clear',
                      style: 'destructive',
                      onPress: () => {
                        endDj(); // first, so the DJ doesn't refill what was just cleared
                        player.clearUpcoming();
                      },
                    },
                  ])
                }
              />
            </View>
          </View>
          {dj && (
            <Text style={[type.label, styles.tip]}>
              {djNothingLeft ? 'Nothing left to play. Change your music taste to bring some back.' : 'The DJ adds more songs as you listen. Clear ends the DJ.'}
            </Text>
          )}
          {showDragTip && upcoming.length > 1 && <Text style={[type.label, styles.tip]}>Press and hold a song to move it.</Text>}
          {index > 0 && (
            <View style={styles.history}>
              <TextButton
                title={showHistory ? 'Hide previous songs' : `Show ${index} previous ${index === 1 ? 'song' : 'songs'}`}
                onPress={() => setShowHistory(!showHistory)}
              />
            </View>
          )}
          {history.map((e, i) => (
            <Pressable key={e.uid} onPress={() => player.skipTo(i)} style={styles.row} accessibilityRole="button">
              <SongText entry={e} past />
            </Pressable>
          ))}
          {current && (
            <View style={[styles.row, { backgroundColor: colors.surfaceRaised }]}>
              <SongText entry={current} subtitle="Now playing" highlight />
            </View>
          )}
          {!upcoming.length && (
            <Text style={[type.label, styles.tip, { marginTop: space.md }]}>
              Nothing after this song. Choose Add to queue on any song to play it next.
            </Text>
          )}
        </View>
      }
      ListFooterComponent={<View style={{ height: space.xxl }} />}
    />
  );
}

/** Songs already played are dimmed with text colours (not opacity), so they stay readable. */
function SongText({ entry, subtitle, highlight, past }: { entry: QueueEntry; subtitle?: string; highlight?: boolean; past?: boolean }) {
  return (
    <>
      <Artwork uri={entry.imageUrl} size={48} />
      <View style={{ flex: 1 }}>
        <Text style={[styles.title, highlight && { color: colors.accent }, past && { color: colors.textDim }]} numberOfLines={1}>
          {entry.name}
        </Text>
        <Text style={styles.artist} numberOfLines={1}>{subtitle ?? entry.artist}</Text>
      </View>
    </>
  );
}

const UpcomingRow = memo(function UpcomingRow({
  entry,
  queueIndex,
  isFirst,
  isLast,
}: {
  entry: QueueEntry;
  queueIndex: number;
  isFirst: boolean;
  isLast: boolean;
}) {
  const drag = useReorderableDrag();
  return (
    <Pressable
      onPress={() => player.skipTo(queueIndex)}
      onLongPress={() => {
        // Haptic here (plain JS), not in the list's onDragStart, which runs off the JS thread on phones.
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
        drag();
      }}
      delayLongPress={250}
      style={({ pressed }) => [styles.row, { backgroundColor: pressed ? colors.surface : colors.bg }]}
      accessibilityRole="button"
      accessibilityLabel={`${entry.name} by ${entry.artist}`}
      accessibilityHint="Plays this song."
      // Screen readers can't drag or reach the ••• inside the row, so the row offers these instead.
      accessibilityActions={[
        ...(isFirst ? [] : [{ name: 'moveUp', label: 'Move up' }]),
        ...(isLast ? [] : [{ name: 'moveDown', label: 'Move down' }]),
        { name: 'remove', label: 'Remove from queue' },
        { name: 'menu', label: 'More options' },
      ]}
      onAccessibilityAction={(e) => {
        const action = e.nativeEvent.actionName;
        if (action === 'moveUp') player.move(queueIndex, queueIndex - 1);
        if (action === 'moveDown') player.move(queueIndex, queueIndex + 1);
        if (action === 'remove') player.remove(entry.uid);
        if (action === 'menu') openTrackMenu(entry, { queueUid: entry.uid });
      }}
    >
      <SongText entry={entry} />
      <IconButton
        name="ellipsis-horizontal"
        label={`More options for ${entry.name}`}
        size={20}
        color={colors.textDim}
        onPress={() => openTrackMenu(entry, { queueUid: entry.uid })}
      />
    </Pressable>
  );
});

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: space.lg },
  history: { paddingHorizontal: space.lg, paddingBottom: space.md, alignItems: 'flex-start' },
  tip: { paddingHorizontal: space.lg, paddingBottom: space.md },
  // Same size and type as TrackRow, so the queue matches other song lists.
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingLeft: space.lg, paddingRight: ROW_RIGHT_PADDING, paddingVertical: space.sm },
  title: { ...type.body, fontWeight: '500' },
  artist: { ...type.label, marginTop: space.xs },
});

// If this screen crashes, show a fallback here instead of losing the whole app.
export { ErrorBoundary } from '../components/ScreenError';
