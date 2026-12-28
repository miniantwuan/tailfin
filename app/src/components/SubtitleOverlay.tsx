// Subtitles for downloaded videos (DESIGN.md §2 "Video downloads" › Playing; DECISIONS.md 2026-11-29):
// expo-video can't load a subtitle file next to a local video, so the saved WebVTT is drawn here, over the
// picture, timed to the player. Because it's part of the app's screen and not of the video, it doesn't
// show in picture in picture or on an AirPlay TV (the phone's own screen still shows it during AirPlay).
// Text subtitles inside the file itself are switched on in the player instead (watch-player applyNative).
import { useEffect, useState } from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';
import type { VideoPlayer } from 'expo-video';
import { cueTextAt, parseWebVtt, type Cue } from '../lib/webvtt';
import { colors, radius, space, type } from '../lib/theme';

// The player's timeUpdate comes every 0.5 s; cues need finer timing, so while a subtitle file is on the
// player sends it every 0.2 s instead (and back to 0.5 s when it's off). Reading player.currentTime on a
// timer instead would block the main thread on Android.
const SUBTITLE_INTERVAL = 0.2;
const NORMAL_INTERVAL = 0.5;

/** A saved .vtt: file:// on phones (read with expo-file-system), http(s) in the web preview. */
async function readText(uri: string): Promise<string> {
  if (Platform.OS === 'web' || /^https?:\/\//i.test(uri)) {
    const r = await fetch(uri);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.text();
  }
  // Loaded lazily so the web build never touches expo-file-system.
  const fs = require('expo-file-system') as typeof import('expo-file-system');
  return new fs.File(uri).text();
}

export function SubtitleOverlay({
  uri,
  player,
  time,
  bottom,
  side,
}: {
  /** The saved .vtt to show, or null for none. */
  uri: string | null;
  player: VideoPlayer;
  /** Where the video is, from the player's timeUpdate event (seconds). */
  time: number;
  /** Distance from the screen's bottom edge: above the bottom bar (and the Next episode card), safe area included. */
  bottom: number;
  /** Distance from each side edge (safe area, gutter, and room left for a card beside the controls). */
  side: number;
}) {
  const [cues, setCues] = useState<Cue[]>([]);

  useEffect(() => {
    setCues([]);
    if (!uri) return;
    let live = true;
    readText(uri)
      .then((s) => live && setCues(parseWebVtt(s)))
      // A file that can't be read just shows nothing; the video plays on.
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [uri]);

  // Finer time updates only while a subtitle file is on.
  const on = !!uri;
  useEffect(() => {
    if (!on) return;
    try {
      player.timeUpdateEventInterval = SUBTITLE_INTERVAL;
    } catch {
      // Not settable on every platform (the web preview): cues then follow the 0.5 s updates.
    }
    return () => {
      try {
        player.timeUpdateEventInterval = NORMAL_INTERVAL;
      } catch {
        // The player may already be released as the screen closes.
      }
    };
  }, [on, player]);

  const text = cues.length ? cueTextAt(cues, time) : '';

  if (!uri || !text) return null;
  return (
    <View style={[styles.wrap, { bottom, left: side, right: side }]} pointerEvents="none">
      {/* Screen readers don't read subtitles out (they'd talk over the dialogue). */}
      <Text style={styles.text} accessible={false} importantForAccessibility="no">
        {text}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { position: 'absolute', alignItems: 'center' },
  // White on a translucent dark backing, so it reads over any frame (DESIGN.md "Legibility": 4.5:1).
  text: {
    ...type.body,
    // DESIGN.md §1 allowed exception: drawn subtitles are 18pt, semibold.
    fontSize: 18,
    fontWeight: '600',
    color: colors.text,
    textAlign: 'center',
    backgroundColor: colors.scrim,
    borderRadius: radius.sm,
    overflow: 'hidden',
    paddingHorizontal: space.sm,
    paddingVertical: space.xs,
  },
});
