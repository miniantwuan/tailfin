// Press-and-hold menu for a video tile (DESIGN.md "Watch" › Tiles). Opens as its own native sheet
// (app/src/app/video-menu.tsx), like the track menu, so iOS layers it correctly.
import { Ionicons } from './Icon';
import { useQueryClient } from '@tanstack/react-query';
import { router } from 'expo-router';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { colors, space, type, touch } from '../lib/theme';
import { useVideoDownloadChecks } from '../lib/videoDownloadActions';
import { useVideoDownload } from '../lib/videoDownloads';
import { canReportVideo, reportVideoProblem, useCanReportProblem } from '../lib/problemReport';
import { runVideoAction, useVideoMenu, videoActions } from '../lib/videoMenu';
import { ActionSheet } from './ActionSheet';
import { VideoImage, videoTitles } from './VideoTile';

export function VideoMenuSheet() {
  const item = useVideoMenu((s) => s.item);
  const context = useVideoMenu((s) => s.context);
  const qc = useQueryClient();
  // "Download" only where this item may be saved (movies and episodes); re-renders as a download changes.
  const savable = item && (item.Type === 'Movie' || item.Type === 'Episode');
  const { checks } = useVideoDownloadChecks(savable ? [item.Id] : []);
  useVideoDownload(item?.Id);
  const canReport = useCanReportProblem();
  if (!item) return null;
  const { title, subtitle } = videoTitles(item);
  const dismiss = () => router.canGoBack() && router.back();
  return (
    <ActionSheet
      header={
        <>
          <VideoImage item={item} shape="still" width={92} />
          <View style={{ flex: 1 }}>
            <Text style={styles.title} numberOfLines={1}>
              {title}
            </Text>
            {subtitle ? (
              <Text style={styles.subtitle} numberOfLines={1}>
                {subtitle}
              </Text>
            ) : null}
          </View>
        </>
      }
    >
      {videoActions(item, qc, context, { downloadable: Boolean(checks[item.Id]?.ok) }).map((a) => (
        <Pressable
          key={a.label}
          style={({ pressed }) => [styles.action, pressed && { backgroundColor: colors.surfaceRaised }]}
          accessibilityRole="button"
          onPress={() => {
            // Close first; the change shows on the screen underneath (or an Alert explains why not).
            dismiss();
            runVideoAction(a);
          }}
        >
          <Ionicons name={a.icon} size={22} color={colors.text} />
          <Text style={styles.actionText}>{a.label}</Text>
        </Pressable>
      ))}
      {/* Phone only (the TV shares videoActions, and has no report form), so it's added here. */}
      {canReport && canReportVideo(item) && context !== 'downloadedShow' ? (
        <Pressable
          style={({ pressed }) => [styles.action, pressed && { backgroundColor: colors.surfaceRaised }]}
          accessibilityRole="button"
          onPress={() => {
            dismiss();
            reportVideoProblem(item);
          }}
        >
          <Ionicons name="flag-outline" size={22} color={colors.text} />
          <Text style={styles.actionText}>Report a problem</Text>
        </Pressable>
      ) : null}
    </ActionSheet>
  );
}

const styles = StyleSheet.create({
  title: { ...type.body, fontWeight: '700' },
  subtitle: { ...type.label, marginTop: space.xs },
  action: { flexDirection: 'row', alignItems: 'center', gap: space.lg, paddingHorizontal: space.lg, minHeight: touch.row },
  actionText: { ...type.body },
});
