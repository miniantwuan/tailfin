import { APP_NAME } from '../../../lib/brand';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '../../../components/Icon';
import { StatusBadge } from '../../../components/StatusBadge';
import { Artwork, Button, Loading, Message } from '../../../components/ui';
import { twuanflix, TwuanflixError } from '../../../lib/twuanflix';
import { statusColor, statusLabel, VIDEO_STATUS, withProgress } from '../../../lib/statusLabels';
import { colors, space, touch, type } from '../../../lib/theme';
import { watchPath } from '../../../lib/watch';

/** Movie / show details with a Request button (and a season picker for TV). */
export default function VideoRequest() {
  const params = useLocalSearchParams<{ type: string; id: string }>();
  const mediaType = params.type === 'tv' ? 'tv' : 'movie';
  const tmdbId = Number(params.id);
  const qc = useQueryClient();
  const [seasons, setSeasons] = useState<Set<number>>(new Set());

  const details = useQuery({ queryKey: ['video', mediaType, tmdbId], queryFn: () => twuanflix.videoDetails(mediaType, tmdbId) });
  const request = useMutation({
    mutationFn: () =>
      twuanflix.requestVideo({ mediaType, tmdbId, seasons: mediaType === 'tv' ? (seasons.size ? [...seasons] : 'all') : undefined }),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['requests'] });
      qc.invalidateQueries({ queryKey: ['search'] });
      // So reopening the show right away shows the seasons as requested.
      qc.invalidateQueries({ queryKey: ['video', mediaType, tmdbId] });
      // Titled by what it is now: "Requested" once approved, "Pending" while an admin decides.
      const approved = res.request.status === 'approved';
      Alert.alert(
        statusLabel(approved ? 'approved' : 'pending'),
        `${approved ? "It's approved. " : 'An admin will review it. '}You can check on it under Requests in the menu.`,
      );
      router.back();
    },
    onError: (err) => {
      const [title, detail] = requestErrorText(err);
      Alert.alert(title, detail);
    },
  });

  if (details.isLoading) return <Loading />;
  if (!details.data) {
    return (
      <Message
        title="Couldn't load this title"
        detail={`Check your connection to the ${APP_NAME} server and try again.`}
        action={<Button title="Try again" variant="secondary" loading={details.isRefetching} onPress={() => details.refetch()} />}
      />
    );
  }
  const d = details.data;
  const requestableSeasons = d.seasons?.filter((s) => s.availability === 'none') ?? [];
  const canRequest = mediaType === 'movie' ? d.availability === 'none' : requestableSeasons.length > 0;
  // Already on Jellyfin (all of it, or some seasons): offer to watch it.
  const watchAt = watchPath({ mediaType, jellyfinId: d.jellyfinId, availability: d.availability });

  const toggleSeason = (n: number) => {
    const next = new Set(seasons);
    if (next.has(n)) next.delete(n);
    else next.add(n);
    setSeasons(next);
  };

  return (
    <ScrollView contentContainerStyle={{ padding: space.lg }}>
      <View style={{ flexDirection: 'row', gap: space.lg }}>
        <Artwork uri={d.posterUrl} size={120} style={{ height: 180 }} placeholderIcon="film-outline" />
        <View style={{ flex: 1 }}>
          <Text style={type.heading}>{d.title}</Text>
          <Text style={type.label}>{[mediaType === 'movie' ? 'Movie' : 'TV show', d.year].filter(Boolean).join(' · ')}</Text>
          {VIDEO_STATUS[d.availability] ? (
            <StatusBadge status={VIDEO_STATUS[d.availability]!} progress={d.progress} style={{ alignSelf: 'flex-start', marginTop: space.sm }} />
          ) : null}
        </View>
      </View>
      {d.overview ? <Text style={[type.body, { color: colors.textDim, marginTop: space.lg, lineHeight: 21 }]}>{d.overview}</Text> : null}

      {mediaType === 'tv' && d.seasons && (
        <View style={{ marginTop: space.xl }}>
          <Text style={[type.heading, { marginBottom: space.sm }]}>Seasons</Text>
          <Text style={[type.label, { marginBottom: space.md }]}>Pick seasons, or leave them all unticked to request every missing season.</Text>
          {d.seasons.map((s) => {
            // Only "Ready" gets the green tick; in-progress seasons get a clock in their status color.
            const requested = s.availability !== 'none';
            const ready = s.availability === 'available';
            const checked = seasons.has(s.seasonNumber);
            const key = VIDEO_STATUS[s.availability] ?? '';
            return (
              <Pressable
                key={s.seasonNumber}
                disabled={requested}
                onPress={() => toggleSeason(s.seasonNumber)}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: requested || checked, disabled: requested }}
                accessibilityLabel={`${s.name}, ${requested ? statusText(s.availability) : `${s.episodeCount} episodes`}`}
                style={styles.season}
              >
                <Ionicons
                  name={ready ? 'checkmark-circle' : requested ? 'time-outline' : checked ? 'checkbox' : 'square-outline'}
                  size={22}
                  color={requested ? statusColor(key) : checked ? colors.accent : colors.textDim}
                />
                <Text style={[type.body, { flex: 1 }]}>{s.name}</Text>
                <Text style={[type.small, { color: requested ? statusColor(key) : colors.textDim }]}>
                  {requested ? withProgress(statusText(s.availability), s.progress) : `${s.episodeCount} episodes`}
                </Text>
              </Pressable>
            );
          })}
        </View>
      )}

      {watchAt && (
        <Button
          title="Watch"
          icon="play"
          variant={canRequest ? 'secondary' : 'primary'}
          onPress={() => {
            router.back();
            router.push(watchAt as never);
          }}
          style={{ marginTop: space.xl }}
        />
      )}
      {canRequest && (
        <Button title="Request" icon="download" loading={request.isPending} onPress={() => request.mutate()} style={{ marginTop: space.xl }} />
      )}
      {canRequest && (
        <Text style={[type.label, { textAlign: 'center', marginTop: space.sm }]}>
          {APP_NAME} will try to find it, but some things can't be found.
        </Text>
      )}
    </ScrollView>
  );
}

/** Plain words for a failed request, chosen by status; never Jellyseerr's or the server's own text. */
function requestErrorText(err: unknown): [string, string] {
  const status = err instanceof TwuanflixError ? err.status : undefined;
  if (status === undefined) return ["Couldn't request", `Couldn't reach the ${APP_NAME} server. Check your connection and try again.`];
  if (status === 403 || status === 429) return ["Couldn't request", "You may have used all your requests for now. Check Requests in the menu, or ask whoever runs your server."];
  if (status === 409) return ["Couldn't request", "It may already be requested, or your account isn't set up for requests yet. Ask whoever runs your server."];
  if (status === 503) return ["Couldn't request", `Movie and TV requests aren't set up on the ${APP_NAME} server yet.`];
  return ["Couldn't request", `Something went wrong on the ${APP_NAME} server. Try again in a moment.`];
}

function statusText(a: string) {
  const key = VIDEO_STATUS[a];
  return key ? statusLabel(key) : 'Not requested';
}

const styles = StyleSheet.create({
  season: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingVertical: space.sm, minHeight: touch.row },
});

// If this screen crashes, show a fallback here instead of losing the whole app.
export { ErrorBoundary } from '../../../components/ScreenError';
