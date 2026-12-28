import * as Haptics from 'expo-haptics';
import { Image } from 'expo-image';
import { router } from 'expo-router';
import { useRef, useState } from 'react';
import { AccessibilityInfo, Alert, ScrollView, type ScrollViewInstance, StyleSheet, Text, View } from 'react-native';
import { Button, Chip, Message, SwitchRow, TextButton, TextField } from '../components/ui';
import {
  clearDraft,
  MAX_TEXT,
  MIN_TEXT,
  pickScreenshot,
  sendDraft,
  updateDraft,
  useFeedbackDraft,
  useHasPlaying,
  type SendError,
} from '../lib/feedback';
import { colors, radius, readableColumn, space, type } from '../lib/theme';
import { useAnnounce } from '../lib/announce';
import { useKeyboardLift } from '../lib/keyboard';

/** DESIGN.md §2 "Send feedback": the two inline errors, in plain words. */
const ERRORS: Record<SendError, string> = {
  offline: "Couldn't send. Check your connection and try again.",
  tooMany: "You've sent a lot just now. Try again in a little while.",
};

const THUMB_HEIGHT = 160;

/**
 * Send feedback: a bug or an idea, with an optional screenshot and what's playing. The server files it
 * as a GitHub issue and a card on the shared board. Reached from Settings › Feedback.
 */
export default function FeedbackScreen() {
  const { kind, text, screenshot, includePlaying } = useFeedbackDraft();
  const hasPlaying = useHasPlaying();
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<SendError>();
  const [done, setDone] = useState(false);
  const lift = useKeyboardLift();
  // The note box is brought to the top of what's left above the keyboard and the pinned Send.
  const scroll = useRef<ScrollViewInstance>(null);
  const formY = useRef(0);
  const noteY = useRef(0);
  const showNote = () => setTimeout(() => scroll.current?.scrollTo({ y: Math.max(0, formY.current + noteY.current - space.md), animated: true }), 250);
  const ready = Boolean(kind) && text.trim().length >= MIN_TEXT;
  // What a disabled Send still needs, once the person has started; spoken on iPhone too.
  const missing = !ready && !error && !done && (kind || text.length > 0) ? (!kind ? "Choose Something's wrong or I have an idea." : 'Add a few more words.') : undefined;
  useAnnounce(missing);

  const send = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setError(undefined);
    const failed = await sendDraft();
    setBusy(false);
    if (failed) {
      setError(failed);
      return;
    }
    clearDraft();
    setDone(true);
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
    AccessibilityInfo.announceForAccessibility("Thanks, it's been sent. We'll look into it.");
  };

  const addScreenshot = async () => {
    setPicking(true);
    try {
      const picked = await pickScreenshot();
      if (picked) updateDraft({ screenshot: picked });
    } catch {
      Alert.alert("Couldn't add that picture", 'Try another one.');
    } finally {
      setPicking(false);
    }
  };

  if (done) {
    return (
      <Message
        icon="checkmark-circle-outline"
        title="Thanks, it's been sent"
        detail="We'll look into it."
        action={<Button title="Done" onPress={() => router.back()} />}
      />
    );
  }

  const thumbWidth = screenshot ? Math.round((THUMB_HEIGHT * screenshot.width) / Math.max(1, screenshot.height)) : 0;

  return (
    <View style={styles.screen}>
      <ScrollView ref={scroll} style={styles.scroll} contentContainerStyle={[styles.container, readableColumn]} keyboardShouldPersistTaps="handled">
      {/* While sending, the form can't change (the draft is cleared once it's sent). */}
      <View style={styles.form} pointerEvents={busy ? 'none' : 'auto'} accessibilityState={{ disabled: busy }} onLayout={(e) => (formY.current = e.nativeEvent.layout.y)}>
      <View style={styles.chips} accessibilityRole="radiogroup" accessibilityLabel="What's it about?">
        <Chip radio label="Something's wrong" active={kind === 'bug'} onPress={() => updateDraft({ kind: 'bug' })} />
        <Chip radio label="I have an idea" active={kind === 'idea'} onPress={() => updateDraft({ kind: 'idea' })} />
      </View>

      <View onLayout={(e) => (noteY.current = e.nativeEvent.layout.y)}>
      <TextField
        onFocus={showNote}
        label={kind === 'idea' ? 'What would you like?' : 'What happened?'}
        value={text}
        onChangeText={(t) => {
          updateDraft({ text: t });
          setError(undefined);
        }}
        multiline
        editable={!busy}
        maxLength={MAX_TEXT}
        textAlignVertical="top"
        // Free text: sentences, autocorrect on (DESIGN.md §2 TextField).
        autoCapitalize="sentences"
        autoCorrect
        style={styles.text}
      />
      </View>

      {screenshot ? (
        <View style={styles.thumbRow}>
          <Image
            source={{ uri: screenshot.uri }}
            style={[styles.thumb, { width: Math.min(thumbWidth, 240) }]}
            contentFit="cover"
            accessible
            accessibilityLabel="Screenshot added"
            accessibilityRole="image"
          />
          <TextButton title="Remove" accessibilityLabel="Remove screenshot" onPress={() => updateDraft({ screenshot: null })} />
        </View>
      ) : (
        <Button title="Add a screenshot" icon="image-outline" variant="secondary" onPress={addScreenshot} loading={picking} style={{ alignSelf: 'flex-start' }} />
      )}

      {hasPlaying && <SwitchRow label="Include what's playing" value={includePlaying} onChange={(v) => updateDraft({ includePlaying: v })} />}

      </View>

      <Text style={type.label}>Sent with your name, device model and app version.</Text>

      </ScrollView>
      {/* Pinned under the form, so Send stays in view above the keyboard. */}
      <View style={[styles.footer, { paddingBottom: lift + space.md }]}>
        <View style={[readableColumn, styles.footerInner]}>
        <Button title="Send" onPress={send} loading={busy} disabled={!ready} />
        {/* A disabled Send says what's missing, once the person has started (DESIGN §4). */}
        {missing ? (
          <Text style={[type.label, styles.hint]} accessibilityLiveRegion="polite">{missing}</Text>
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
  form: { gap: space.xl },
  hint: { marginTop: space.sm },
  screen: { flex: 1 },
  scroll: { flex: 1 },
  footer: { paddingTop: space.md, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border, backgroundColor: colors.bg },
  footerInner: { paddingHorizontal: space.lg },
  container: { padding: space.lg, paddingBottom: space.xxl, gap: space.xl },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm },
  text: { minHeight: 140, paddingTop: space.md },
  thumbRow: { flexDirection: 'row', alignItems: 'flex-end', gap: space.lg },
  thumb: { height: THUMB_HEIGHT, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface },
  error: { ...type.body, color: colors.danger, marginTop: space.sm },
});

// If this screen crashes, show a fallback here instead of losing the whole app.
export { ErrorBoundary } from '../components/ScreenError';
