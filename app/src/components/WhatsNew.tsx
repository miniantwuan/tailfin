// "What's new" after an update (roadmap 1.7, DESIGN.md §2 "What's new"): the gate that decides whether to
// open it, and the sheet itself.
import * as Application from 'expo-application';
import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { CLIENT_VERSION } from '../lib/jellyfin';
import { useSession } from '../lib/session';
import { sheetBottomPadding, useSheetMaxHeight } from '../lib/sheet';
import { readJson, saveJson } from '../lib/storage';
import { colors, readableColumn, space, type } from '../lib/theme';
import { notesFor, whatsNewPlan } from '../lib/whatsNew';
import { Button } from './ui';

const SEEN_KEY = 'twuanflix.whatsNewSeen';
const appVersion = () => Application.nativeApplicationVersion ?? CLIENT_VERSION;

/**
 * Opens the sheet once after the app's version changes: when someone is signed in and a tab is in front,
 * so it never covers sign-in or a screen opened from a link. Render it once the session has loaded.
 */
export function WhatsNewGate({ onTabs }: { onTabs: boolean }) {
  const signedIn = useSession((s) => Boolean(s.session));
  const [waiting, setWaiting] = useState(false);

  useEffect(() => {
    const signedInAtStart = Boolean(useSession.getState().session);
    let gone = false;
    void (async () => {
      const seen = await readJson<string>(SEEN_KEY);
      // Couldn't read: say nothing this time, and don't overwrite what may be there.
      if (gone || !seen.ok) return;
      const plan = whatsNewPlan(seen.value, appVersion(), signedInAtStart);
      if (plan === 'remember') await saveJson(SEEN_KEY, appVersion()).catch(() => undefined);
      if (plan === 'show') setWaiting(true);
    })();
    return () => {
      gone = true;
    };
  }, []);

  useEffect(() => {
    if (!waiting || !signedIn || !onTabs) return;
    setWaiting(false);
    // Saved as it opens, so it shows once even if the app is closed while it's up.
    void saveJson(SEEN_KEY, appVersion()).catch(() => undefined);
    router.push('/whats-new');
  }, [waiting, signedIn, onTabs]);

  return null;
}

export function WhatsNewSheet() {
  const insets = useSafeAreaInsets();
  const maxHeight = useSheetMaxHeight();
  const version = appVersion();
  const notes = notesFor(version);
  const close = () => (router.canGoBack() ? router.back() : router.replace('/'));
  // Opened by its address on a version with nothing to say: close again instead of showing an empty sheet.
  useEffect(() => {
    if (!notes) close();
  }, [notes]);
  if (!notes) return null;

  return (
    // The scroll view is the whole sheet, as in ActionSheet: iOS resizes a scroll view nested inside a native
    // sheet to the whole sheet (STATUS 2026-12-19), so the button scrolls with the lines instead of being pinned.
    <ScrollView style={[styles.sheet, { maxHeight }]} contentContainerStyle={[styles.content, { paddingBottom: sheetBottomPadding(insets.bottom) }]}>
      <Text style={type.heading} accessibilityRole="header">
        What’s new
      </Text>
      <Text style={[type.label, styles.version]}>Version {version}</Text>
      <View style={styles.notes}>
        {notes.map((line) => (
          <View key={line} style={styles.note} accessible accessibilityLabel={line}>
            <Text style={[type.body, styles.dot]}>•</Text>
            <Text style={[type.body, styles.noteText]}>{line}</Text>
          </View>
        ))}
      </View>
      <Button title="Done" onPress={close} />
    </ScrollView>
  );
}

// One line of type.body. The dot is text too, so it stays beside the first line at any text size.
const BODY_LINE = 20;
const styles = StyleSheet.create({
  sheet: { backgroundColor: colors.surface },
  content: { ...readableColumn, paddingHorizontal: space.lg, paddingTop: space.xl },
  version: { marginTop: space.xs },
  notes: { marginTop: space.lg, marginBottom: space.xl, gap: space.md },
  note: { flexDirection: 'row', gap: space.md },
  dot: { color: colors.textDim, lineHeight: BODY_LINE },
  noteText: { flex: 1, lineHeight: BODY_LINE },
});
