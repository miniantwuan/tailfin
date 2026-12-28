// "Report a problem" on the TV (DESIGN.md §9 "Report a problem"): a panel at the right with the phone's
// reasons as a pick-one list, "Ask for a new copy", and Send. No typing: a remote makes it slow, so
// "Something else" (which needs a note) is left to the phone. Opened from the video menu.
import { useState } from 'react';
import { AccessibilityInfo, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { VideoItem } from '../../lib/jellyfin';
import { problemChoices, sendProblem, videoTarget, type ProblemKey, type SendError } from '../../lib/problemReport';
import { colors, space, tvType } from '../../lib/theme';
import { TvButton, TvRow } from './Focus';
import { TvPanel } from './TvPanel';

const ERRORS: Record<SendError, string> = {
  offline: "Couldn't send. Check your connection and try again.",
  tooMany: "You've sent a lot just now. Try again in a little while.",
};

export function ReportPanel({ item, onClose }: { item: VideoItem; onClose: () => void }) {
  const target = videoTarget(item);
  const [problem, setProblem] = useState<ProblemKey>();
  const [redownload, setRedownload] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();
  const [done, setDone] = useState(false);
  const about = [target.item.title, target.subtitle].filter(Boolean).join(' · ');

  const send = async () => {
    if (busy) return;
    if (!problem) {
      setMessage("Choose what's wrong.");
      return;
    }
    setBusy(true);
    setMessage(undefined);
    const failed = await sendProblem(target, problem, '', redownload);
    setBusy(false);
    if (failed) setMessage(ERRORS[failed]);
    else {
      setDone(true);
      AccessibilityInfo.announceForAccessibility("Thanks, it's been reported");
    }
  };

  if (done) {
    return (
      <TvPanel title="Thanks, it's been reported" note="Whoever runs this server will take a look." onClose={onClose}>
        <View style={styles.done}>
          <TvButton title="Done" variant="primary" preferred onPress={onClose} />
        </View>
      </TvPanel>
    );
  }

  return (
    <TvPanel title="Report a problem" note={about} onClose={onClose}>
      {/* The reasons scroll; the switch, Send and the line above it stay in view. */}
      <ScrollView style={styles.list}>
        <View accessibilityRole="radiogroup" accessibilityLabel="What's wrong?">
          <Text style={styles.group} accessibilityRole="header">
            What's wrong?
          </Text>
          {problemChoices(target.item.type)
            .filter((c) => c.key !== 'other')
            .map((c, i) => (
              <TvRow
                key={c.key}
                label={c.label}
                checked={problem === c.key}
                preferred={i === 0}
                onPress={() => {
                  if (busy) return;
                  setProblem(c.key);
                  setMessage(undefined);
                }}
              />
            ))}
        </View>
      </ScrollView>
      <View style={styles.pinned}>
        <TvRow label="Ask for a new copy" switchValue={redownload} onPress={() => !busy && setRedownload((v) => !v)} />
      </View>
      <View style={styles.footer}>
        {message ? (
          <Text style={[tvType.label, styles.message]} accessibilityRole="alert" accessibilityLiveRegion="polite">
            {message}
          </Text>
        ) : (
          <Text style={tvType.label}>Sent with your name and details of this TV.</Text>
        )}
        <TvButton title="Send report" variant="primary" loading={busy} onPress={send} />
      </View>
    </TvPanel>
  );
}

const styles = StyleSheet.create({
  list: { marginTop: space.md, flex: 1 },
  // Group headings: body, bold, in `text` (§9), lined up with the rows' text.
  group: { ...tvType.body, fontWeight: '700', marginBottom: space.xs, paddingHorizontal: space.lg },
  pinned: { paddingTop: space.sm },
  footer: { paddingTop: space.md, paddingHorizontal: space.lg, gap: space.md },
  // Essential, so `text`, never textDim (§9).
  message: { color: colors.text },
  done: { paddingTop: space.xl, paddingHorizontal: space.lg },
});
