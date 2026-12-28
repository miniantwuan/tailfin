import * as Haptics from 'expo-haptics';
import { router } from 'expo-router';
import { useRef, useState } from 'react';
import { AccessibilityInfo, ScrollView, type ScrollViewInstance, StyleSheet, Text, View } from 'react-native';
import { Button, Chip, FormHeading, Message, SwitchRow, TextField } from '../components/ui';
import { MAX_NOTE, MIN_OTHER_NOTE, problemChoices, sendProblem, useProblemTarget, type ProblemKey, type SendError } from '../lib/problemReport';
import { colors, readableColumn, space, type } from '../lib/theme';
import { useAnnounce } from '../lib/announce';
import { useKeyboardLift } from '../lib/keyboard';

/** DESIGN.md §2 "Report a problem": the two inline errors, in plain words (the same as Send feedback). */
/** Tall enough for three lines of a note. */
const NOTE_HEIGHT = 96;

const ERRORS: Record<SendError, string> = {
  offline: "Couldn't send. Check your connection and try again.",
  tooMany: "You've sent a lot just now. Try again in a little while.",
};

/**
 * Report a problem with one song, episode or movie, and optionally ask for a new copy.
 * Opened from the song menu and the video menu. Whoever runs the server reads it on the admin pages.
 */
export default function ReportProblemScreen() {
  const target = useProblemTarget((s) => s.target);
  const [problem, setProblem] = useState<ProblemKey>();
  const [note, setNote] = useState('');
  const [redownload, setRedownload] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<SendError>();
  const [done, setDone] = useState(false);
  const lift = useKeyboardLift();
  // The note box is brought to the top of what's left above the keyboard and the pinned Send.
  const scroll = useRef<ScrollViewInstance>(null);
  const formY = useRef(0);
  const noteY = useRef(0);
  const showNote = () => setTimeout(() => scroll.current?.scrollTo({ y: Math.max(0, formY.current + noteY.current - space.md), animated: true }), 250);

  const needsNote = problem === 'other';
  const ready = Boolean(problem) && (!needsNote || note.trim().length >= MIN_OTHER_NOTE);
  // What a disabled Send still needs, once the person has started; spoken on iPhone too.
  const missing = !ready && !error && !done && (problem || note.length > 0) ? (!problem ? "Choose what's wrong." : "Add a few words about what's wrong.") : undefined;
  useAnnounce(missing);

  if (!target) return <Message icon="alert-circle-outline" title="Nothing to report" detail="Open a song, episode or movie's menu and choose Report a problem." />;


  const send = async () => {
    if (!ready || busy || !problem) return;
    setBusy(true);
    setError(undefined);
    const failed = await sendProblem(target, problem, note, redownload);
    setBusy(false);
    if (failed) {
      setError(failed);
      return;
    }
    setDone(true);
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
    AccessibilityInfo.announceForAccessibility("Thanks, it's been reported. Whoever runs this server will take a look.");
  };

  if (done) {
    return (
      <Message
        icon="checkmark-circle-outline"
        title="Thanks, it's been reported"
        detail="Whoever runs this server will take a look."
        action={<Button title="Done" onPress={() => router.back()} />}
      />
    );
  }

  return (
    <View style={styles.screen}>
      <ScrollView ref={scroll} style={styles.scroll} contentContainerStyle={[styles.container, readableColumn]} keyboardShouldPersistTaps="handled">
      <View accessible accessibilityRole="header" accessibilityLabel={[target.item.title, target.item.by, target.item.detail].filter(Boolean).join(', ')}>
        <Text style={styles.title} numberOfLines={2}>
          {target.item.title}
        </Text>
        {target.subtitle ? (
          <Text style={[type.label, styles.subtitle]} numberOfLines={2}>
            {target.subtitle}
          </Text>
        ) : null}
      </View>

      {/* While sending, the form can't change. */}
      <View style={styles.form} pointerEvents={busy ? 'none' : 'auto'} accessibilityState={{ disabled: busy }} onLayout={(e) => (formY.current = e.nativeEvent.layout.y)}>
        <View>
          <FormHeading title="What's wrong?" />
          <View style={styles.chips} accessibilityRole="radiogroup" accessibilityLabel="What's wrong?">
            {problemChoices(target.item.type).map((c) => (
              <Chip
                key={c.key}
                radio
                label={c.label}
                active={problem === c.key}
                onPress={() => {
                  setProblem(c.key);
                  setError(undefined);
                }}
              />
            ))}
          </View>
        </View>

        <View onLayout={(e) => (noteY.current = e.nativeEvent.layout.y)}>
        <TextField
          onFocus={showNote}
          label={needsNote ? 'What happened?' : 'Anything to add? (optional)'}
          value={note}
          onChangeText={(t) => {
            setNote(t);
            setError(undefined);
          }}
          multiline
          editable={!busy}
          maxLength={MAX_NOTE}
          textAlignVertical="top"
          // Free text: sentences, autocorrect on (DESIGN.md §2 TextField).
          autoCapitalize="sentences"
          autoCorrect
          style={styles.text}
        />
        </View>

        <View>
          <FormHeading title="A new copy" />
          <Text style={[type.label, styles.groupNote]}>Whoever runs this server decides. Nothing is replaced until they do.</Text>
          <SwitchRow label="Ask for a new copy" value={redownload} onChange={setRedownload} />
        </View>
      </View>

      <Text style={type.label}>
        Sent with your name, device model, system version and app version{target.position !== undefined ? ', and how far into the song you were' : ''}.
      </Text>

      </ScrollView>
      {/* Pinned under the form, so Send stays in view above the keyboard. */}
      <View style={[styles.footer, { paddingBottom: lift + space.md }]}>
        <View style={[readableColumn, styles.footerInner]}>
        <Button title="Send report" onPress={send} loading={busy} disabled={!ready} />
        {/* A disabled Send says what's missing, once the person has started (DESIGN §4). */}
        {missing ? (
          <Text style={[type.label, styles.hint]} accessibilityLiveRegion="polite">
            {missing}
          </Text>
        ) : null}
        {error && (
          <Text style={styles.error} accessibilityRole="alert" accessibilityLiveRegion="polite">
            {ERRORS[error]}
          </Text>
        )}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  scroll: { flex: 1 },
  footer: { paddingTop: space.md, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border, backgroundColor: colors.bg },
  footerInner: { paddingHorizontal: space.lg },
  container: { padding: space.lg, paddingBottom: space.xxl, gap: space.xl },
  form: { gap: space.xl },
  title: { ...type.heading },
  subtitle: { marginTop: space.xs },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm },
  groupNote: { marginBottom: space.sm },
  text: { minHeight: NOTE_HEIGHT, paddingTop: space.md },
  hint: { marginTop: space.sm },
  error: { ...type.body, color: colors.danger, marginTop: space.sm },
});

// If this screen crashes, show a fallback here instead of losing the whole app.
export { ErrorBoundary } from '../components/ScreenError';
