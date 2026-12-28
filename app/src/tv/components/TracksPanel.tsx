// "Subtitles & audio" on the TV (DESIGN.md §9 "Player"): a panel at the right (`surface`, inside
// tvSafe), with the phone's names and notes. Focus starts on the current choice; Select chooses and
// closes; Back closes with no change. Used before playing (movie and show pages) and in the player.
import { useEffect, useRef } from 'react';
import { ScrollView, StyleSheet, Text, View, type HostInstance } from 'react-native';
import type { SubtitleTrack, VideoTrack } from '../../lib/jellyfin';
import { space, tvType } from '../../lib/theme';
import { audioLabel, BURN_IN_NOTE, numbered, subtitleLabel } from '../lib/trackLabels';
import { requestFocus } from '../lib/focus';
import { TvRow } from './Focus';
import { TvPanel } from './TvPanel';

export function TracksPanel({
  audio,
  subtitles,
  audioIndex,
  subtitleIndex,
  onChoose,
  onClose,
  note,
  focusOn,
}: {
  audio: VideoTrack[];
  subtitles: SubtitleTrack[];
  audioIndex?: number;
  /** -1 or undefined = off. */
  subtitleIndex?: number;
  onChoose: (kind: 'audio' | 'subtitle', index: number) => void;
  onClose: () => void;
  /** One line under the title (e.g. "Saved for every episode of this show"). */
  note?: string;
  /** Which group focus starts in. Default: audio when there's a choice of audio, else subtitles. */
  focusOn?: 'audio' | 'subtitle';
}) {
  const audioNames = numbered(audio, audioLabel);
  const subtitleNames = numbered(subtitles, (t) => subtitleLabel(t));
  const subOff = subtitleIndex === undefined || subtitleIndex < 0;
  const pick = (kind: 'audio' | 'subtitle', index: number) => {
    onChoose(kind, index);
    onClose();
  };
  // Focus starts on the current audio choice when there's a choice of audio, else on the current subtitles.
  const focusAudio = audio.length > 1 && (focusOn !== 'subtitle' || subtitles.length === 0);
  // hasTVPreferredFocus alone may lose to the button that opened the panel; move focus explicitly too.
  const current = useRef<HostInstance>(null);
  useEffect(() => {
    const t = setTimeout(() => requestFocus(current.current), 50);
    return () => clearTimeout(t);
  }, []);
  const at = (isCurrent: boolean) => (isCurrent ? current : undefined);
  return (
    <TvPanel title="Subtitles & audio" note={note} onClose={onClose}>
        <ScrollView style={{ marginTop: space.md }} contentContainerStyle={{ paddingBottom: space.lg }}>
          {/* A single track is still listed, so it's plain which audio plays (owner, 2026-12-19). */}
          {audio.length > 0 && (
            <View accessibilityRole="radiogroup" accessibilityLabel="Audio">
              <Text style={[styles.group, styles.heading]} accessibilityRole="header">
                Audio
              </Text>
              {audio.map((t, i) => (
                <TvRow
                  key={t.index}
                  label={audioNames[i]}
                  detail={t.isDefault ? 'Default' : undefined}
                  checked={t.index === audioIndex}
                  ref={at(focusAudio && t.index === audioIndex)}
                  preferred={focusAudio && t.index === audioIndex}
                  onPress={() => pick('audio', t.index)}
                />
              ))}
            </View>
          )}
          {subtitles.length > 0 && (
            <View accessibilityRole="radiogroup" accessibilityLabel="Subtitles">
              <Text style={[styles.group, styles.heading, audio.length > 0 && { marginTop: space.xl }]} accessibilityRole="header">
                Subtitles
              </Text>
              <TvRow ref={at(!focusAudio && subOff)} label="Off" checked={subOff} preferred={!focusAudio && subOff} onPress={() => pick('subtitle', -1)} />
              {subtitles.map((t, i) => (
                <TvRow
                  key={t.index}
                  label={subtitleNames[i]}
                  detail={t.isDefault ? 'Default' : undefined}
                  warning={t.needsBurnIn ? BURN_IN_NOTE : undefined}
                  checked={t.index === subtitleIndex}
                  ref={at(!focusAudio && t.index === subtitleIndex)}
                  preferred={!focusAudio && t.index === subtitleIndex}
                  onPress={() => pick('subtitle', t.index)}
                />
              ))}
            </View>
          )}
        </ScrollView>
    </TvPanel>
  );
}

const styles = StyleSheet.create({
  heading: { marginBottom: space.xs, paddingHorizontal: space.lg },
  // Group headings: body, bold, in `text` (§9; nothing essential in textDim).
  group: { ...tvType.body, fontWeight: '700' },
});
