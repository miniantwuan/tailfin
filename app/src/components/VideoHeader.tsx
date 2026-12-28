import { Image } from 'expo-image';
import { LinearGradient } from 'expo-linear-gradient';
import { useState, type ReactNode } from 'react';
import { Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { videoImageUrl, type VideoItem } from '../lib/jellyfin';
import { colors, readableWidth, space, type } from '../lib/theme';
import { metaLine } from '../lib/watch';
import { Artwork } from './ui';

const HEADER_HEIGHT = 44;
const OVERVIEW_LINES = 4;

/**
 * Movie and show page header (DESIGN.md "Watch"): backdrop fading into the page (or the poster when
 * there's no backdrop), title, meta line, actions, overview. The page's header is transparent, so a
 * scrim at the top keeps the status bar and back arrow readable over bright images.
 */
export function VideoHeader({ item, actions, secondary, note }: { item: VideoItem; actions: ReactNode; secondary: ReactNode; note?: string }) {
  const { width, height: windowHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  // 16:9, but never more than half the screen: on a tablet in landscape a full 16:9 backdrop pushed Play
  // to the bottom edge (the picture is cropped to fit).
  const height = Math.min((width * 9) / 16, windowHeight * 0.5);
  const uri = videoImageUrl(item, 'backdrop', Math.round(width * 2));
  const [failed, setFailed] = useState<string | undefined>();
  const [expanded, setExpanded] = useState(false);
  const [cutOff, setCutOff] = useState(false);
  const meta = metaLine(item);
  const hasBackdrop = Boolean(uri) && failed !== uri;
  const topFade = insets.top + HEADER_HEIGHT + space.xl;

  return (
    <View>
      {hasBackdrop ? (
        <View style={{ width, height: Math.max(height, topFade + space.xxl), backgroundColor: colors.surface }}>
          <Image source={{ uri }} style={StyleSheet.absoluteFill} contentFit="cover" transition={150} onError={() => setFailed(uri)} accessibilityIgnoresInvertColors />
          <LinearGradient colors={[colors.scrim, 'transparent']} style={[styles.top, { height: topFade }]} />
          <LinearGradient colors={['transparent', colors.bg]} style={styles.fade} />
        </View>
      ) : (
        // No backdrop: the poster, centered under the header (DESIGN.md "Watch").
        <View style={{ alignItems: 'center', paddingTop: insets.top + HEADER_HEIGHT + space.md, paddingBottom: space.xxl }}>
          <Artwork
            uri={videoImageUrl(item, 'poster', 360)}
            size={160}
            style={{ height: 240 }}
            placeholderIcon={item.Type === 'Movie' ? 'film-outline' : 'tv-outline'}
          />
        </View>
      )}
      <View style={[styles.body, hasBackdrop && { marginTop: -space.xl }]}>
        <Text style={type.title} accessibilityRole="header">
          {item.Name}
        </Text>
        {meta ? <Text style={[type.label, { marginTop: space.xs }]}>{meta}</Text> : null}
        <View style={styles.actions}>{actions}</View>
        <View style={styles.secondary}>{secondary}</View>
        {/* One line about the action row, e.g. why there's no Download (DESIGN.md §2 "Video downloads"). */}
        {note ? <Text style={[type.label, { marginTop: space.md }]}>{note}</Text> : null}
        {item.Overview ? (
          <Pressable
            onPress={() => setExpanded((e) => !e)}
            disabled={!cutOff}
            accessibilityRole={cutOff ? 'button' : 'text'}
            accessibilityHint={cutOff ? (expanded ? 'Shows less' : 'Shows the full description') : undefined}
          >
            <Text
              style={[type.body, { marginTop: space.lg, maxWidth: readableWidth }]}
              numberOfLines={expanded ? undefined : OVERVIEW_LINES}
              // Only a tap target when the text is actually cut off.
              onTextLayout={(e) => !expanded && e.nativeEvent.lines.length >= OVERVIEW_LINES && setCutOff(true)}
            >
              {item.Overview}
            </Text>
          </Pressable>
        ) : null}
        {item.Genres?.length ? <Text style={[type.label, { marginTop: space.sm }]}>{item.Genres.slice(0, 3).join(', ')}</Text> : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  top: { position: 'absolute', left: 0, right: 0, top: 0 },
  fade: { position: 'absolute', left: 0, right: 0, bottom: 0, height: '55%' },
  body: { paddingHorizontal: space.lg },
  // Kept to the reading width, like the description under them: on a tablet Play was one bar across the screen.
  actions: { flexDirection: 'row', gap: space.md, marginTop: space.lg, maxWidth: readableWidth },
  secondary: { flexDirection: 'row', justifyContent: 'space-around', marginTop: space.lg, maxWidth: readableWidth },
});
