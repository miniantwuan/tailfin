// Request rows for music that isn't in the library yet (from Lidarr), shared by
// Search and the requestable-artist page.
import { APP_NAME } from '../lib/brand';
import { Ionicons } from './Icon';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { router } from 'expo-router';
import { useState } from 'react';
import { Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import { twuanflix, TwuanflixError, type MusicResult } from '../lib/twuanflix';
import { statusLabel } from '../lib/statusLabels';
import { colors, radius, space, type } from '../lib/theme';
import { StatusBadge } from './StatusBadge';
import { Artwork } from './ui';

/** Plain words for a failed music request, chosen by what went wrong (never Lidarr's or the server's text). */
function requestErrorText(err: unknown, kind: MusicResult['kind']): [string, string] {
  const status = err instanceof TwuanflixError ? err.status : undefined;
  if (status === undefined) return ["Couldn't request", `Couldn't reach the ${APP_NAME} server. Check your connection and try again.`];
  if (status === 429) {
    return kind === 'artist'
      ? ['Not enough album requests left', 'Requesting every album uses one request per album. Try requesting albums one at a time, or check how many you have left under Requests in the menu.']
      : ['No album requests left', 'Check Requests in the menu to see when you can request more.'];
  }
  if (status === 503) return ["Couldn't request", 'Music requests are unavailable right now. Try again in a few minutes.'];
  return ["Couldn't request", `Something went wrong on the ${APP_NAME} server. Try again in a moment.`];
}

/** Confirm-then-request for an artist (every album) or a single album. */
export function useMusicRequest(result: MusicResult) {
  const qc = useQueryClient();
  // What this tap requested, if anything, as a status key ("pending", "searching"). "added" comes
  // from the latest data, so it stays right after refetches.
  const [requested, setStatus] = useState<string | null>(null);
  const status = requested ?? (result.inLidarr ? 'added' : null);
  const request = useMutation({
    mutationFn: () => twuanflix.requestMusic(result),
    onSuccess: (res) => {
      const pending = res.request.status === 'pending';
      // Approved isn't downloading yet: the server still has to find it.
      setStatus(pending ? 'pending' : 'searching');
      qc.invalidateQueries({ queryKey: ['requests'] });
      qc.invalidateQueries({ queryKey: ['musicArtist'] });
      // No popup: the Request button turns into a Pending / Requested badge.
    },
    onError: (err) => {
      const [title, detail] = requestErrorText(err, result.kind);
      Alert.alert(title, detail);
    },
  });

  const confirm = () =>
    Alert.alert(
      result.kind === 'artist' ? `Request every ${result.title} album?` : 'Request album?',
      result.kind === 'artist'
        ? `This asks for albums by ${result.title}, plus new ones as they come out. ${APP_NAME} will try to find them, but some can't be found. To get just one album, pick it from the list instead.`
        : `${result.title} by ${result.artistName}. ${APP_NAME} will try to find it, but some things can't be found.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Request', onPress: () => request.mutate() },
      ],
    );

  return { status, busy: request.isPending, confirm };
}

/** Artists open their album list; albums get a Request button. */
export function MusicRequestRow({
  result,
  showArtist = true,
  coveredBy,
  disabled,
  quiet,
}: {
  result: MusicResult;
  showArtist?: boolean;
  /** Status key when a request for the whole artist already covers this album (e.g. "searching"). */
  coveredBy?: string | null;
  /** Ignore taps, e.g. while the whole-artist request is sending. */
  disabled?: boolean;
  /** Secondary-style pill, for pages that already have a main Request button. */
  quiet?: boolean;
}) {
  const own = useMusicRequest(result);
  const status = own.status ?? coveredBy ?? null;
  const { busy, confirm } = own;
  const isArtist = result.kind === 'artist';
  const subtitle = isArtist
    ? ['Not in your library', result.disambiguation].filter(Boolean).join(' · ')
    : [[result.albumType ?? 'Album', ...(result.secondaryTypes ?? [])].join(', '), showArtist ? result.artistName : null, result.year].filter(Boolean).join(' · ');

  const body = (
    <>
      <Artwork uri={result.imageUrl} size={52} rounded={isArtist} />
      <View style={{ flex: 1 }}>
        <Text style={styles.title} numberOfLines={1}>{result.title}</Text>
        <Text style={type.label} numberOfLines={1}>{subtitle}</Text>
      </View>
    </>
  );

  if (isArtist) {
    return (
      <Pressable
        onPress={() => router.push(`/music-artist/${result.foreignId}`)}
        accessibilityRole="button"
        accessibilityLabel={`${result.title}, see albums you can request`}
        style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.surface }]}
      >
        {body}
        <Ionicons name="chevron-forward" size={20} color={colors.textDim} />
      </Pressable>
    );
  }
  const canRequest = !status && !disabled && !busy;
  return (
    // The whole row asks to request it, same as the button.
    <Pressable
      onPress={canRequest ? confirm : undefined}
      disabled={!canRequest}
      accessibilityRole="button"
      accessibilityLabel={`${result.title} by ${result.artistName}, ${status ? statusLabel(status) : 'not in your library. Request'}`}
      style={({ pressed }) => [styles.row, pressed && canRequest && { backgroundColor: colors.surface }]}
    >
      {body}
      {status ? <StatusBadge status={status} /> : <RequestPill busy={busy} disabled={disabled} quiet={quiet} onPress={confirm} />}
    </Pressable>
  );
}

/**
 * The Request button in a list row, shown only while something can still be requested; once it
 * has a status, show a `StatusBadge` instead (DESIGN.md §2).
 */
export function RequestPill({ busy, disabled, quiet, onPress }: { busy?: boolean; disabled?: boolean; quiet?: boolean; onPress: () => void }) {
  const off = Boolean(busy || disabled);
  return (
    <Pressable
      onPress={onPress}
      disabled={off}
      // ~31pt pill + 8pt slop each side clears the 44pt target (DESIGN.md §3).
      hitSlop={8}
      accessibilityRole="button"
      accessibilityLabel="Request"
      accessibilityState={{ disabled: off, busy: Boolean(busy) }}
      style={[styles.pill, { backgroundColor: quiet ? colors.surfaceRaised : colors.accent }, disabled && { opacity: 0.4 }]}
    >
      <Text style={[type.small, { color: quiet ? colors.text : colors.accentText, fontWeight: '700' }]}>{busy ? '…' : 'Request'}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.sm },
  title: type.rowTitle,
  pill: { paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.pill },
});
