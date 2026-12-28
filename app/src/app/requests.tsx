import { APP_NAME } from '../lib/brand';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { router } from 'expo-router';
import { useState } from 'react';
import { Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { StatusBadge } from '../components/StatusBadge';
import { Artwork, Button, Loading, Message, SectionHeader, Segmented } from '../components/ui';
import { twuanflix, TwuanflixError, type Limit, type MusicRequest, type VideoRequest } from '../lib/twuanflix';
import { useSession } from '../lib/session';
import { VIDEO_STATUS } from '../lib/statusLabels';
import { openRequestResult } from '../lib/watch';
import { colors, readableColumn, space, type } from '../lib/theme';

export default function Requests() {
  const hasTwuanflix = useSession((s) => Boolean(s.session?.twuanflixUrl));
  const isAdmin = useSession((s) => Boolean(s.session?.isAdmin));
  const [tab, setTab] = useState<'music' | 'video'>('music');

  if (!hasTwuanflix) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.bg }}>
        <Message
          icon="download-outline"
          title={`Requests need the ${APP_NAME} server`}
          detail={`Ask whoever runs your Jellyfin server for the ${APP_NAME} server address, then add it in Settings.`}
          action={<Button title="Open settings" onPress={() => router.push('/settings')} />}
        />
      </View>
    );
  }

  return (
    // A pushed screen (from the menu): the title is in the stack header (DESIGN.md §2 "Menu and tabs").
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <View style={[{ paddingHorizontal: space.lg, paddingTop: space.lg, paddingBottom: space.md }, readableColumn]}>
        <Segmented
          label="Requests section"
          options={[
            { key: 'music', label: 'Music' },
            { key: 'video', label: 'Movies & TV' },
          ]}
          value={tab}
          onChange={setTab}
        />
      </View>
      {tab === 'music' ? <MusicRequests isAdmin={isAdmin} /> : <VideoRequests />}
    </View>
  );
}

/** Same words for both tabs; never the server's own error text (DESIGN.md §4). */
function LoadError({ retry, retrying }: { retry: () => void; retrying: boolean }) {
  return (
    <Message
      title="Couldn't load requests"
      detail="Check your connection and try again."
      action={<Button title="Try again" variant="secondary" loading={retrying} onPress={retry} />}
    />
  );
}

function MusicRequests({ isAdmin }: { isAdmin: boolean }) {
  const qc = useQueryClient();
  const scope = isAdmin ? 'all' : 'mine';
  const q = useQuery({ queryKey: ['requests', 'music', scope], queryFn: () => twuanflix.musicRequests(scope), refetchInterval: 30_000 });
  const myName = useSession((s) => s.session?.userName);

  if (q.isLoading) return <Loading />;
  if (q.error) return <LoadError retry={() => void q.refetch()} retrying={q.isRefetching} />;
  const all = q.data?.requests ?? [];
  const pending = all.filter((r) => r.status === 'pending');
  const others = all.filter((r) => r.status !== 'pending');

  return (
    <ScrollView contentContainerStyle={readableColumn} refreshControl={<RefreshControl refreshing={q.isRefetching} onRefresh={() => void qc.invalidateQueries({ queryKey: ['requests'] })} tintColor={colors.accent} />}>
      <LimitLine kind="music" />
      {!all.length && <Message icon="musical-notes-outline" title="No music requests yet" detail="Search for an artist or album that isn't in the library and tap Request." />}

      {pending.length > 0 && (
        <>
          <SectionHeader title={isAdmin ? 'Needs approval' : 'Waiting for approval'} />
          {pending.map((r) => (
            <MusicRow key={r.id} r={r} showUser={isAdmin}>
              <RequestActions r={r} actions={isAdmin ? ['approve', 'decline'] : ['cancel']} />
            </MusicRow>
          ))}
        </>
      )}

      {others.length > 0 && (
        <>
          <SectionHeader title="History" />
          {others.map((r) => (
            <MusicRow key={r.id} r={r} showUser={isAdmin && r.requestedBy !== myName}>
              <StatusBadge status={r.status} />
              {isAdmin && r.status === 'failed' && <RequestActions r={r} actions={['retry']} />}
            </MusicRow>
          ))}
        </>
      )}
      <View style={{ height: space.xxl }} />
    </ScrollView>
  );
}

function MusicRow({ r, showUser, children }: { r: MusicRequest; showUser: boolean; children: React.ReactNode }) {
  return (
    <View style={styles.row}>
      <Artwork uri={r.imageUrl} size={52} rounded={r.kind === 'artist'} />
      <View style={{ flex: 1 }}>
        <Text style={styles.title} numberOfLines={1}>{r.title}</Text>
        <Text style={type.label} numberOfLines={1}>
          {[r.kind === 'artist' ? 'Artist' : r.artistName, showUser ? `by ${r.requestedBy}` : null].filter(Boolean).join(' · ')}
        </Text>
        {/* Never Lidarr's own text (DESIGN.md §4). */}
        {r.status === 'failed' ? <Text style={[type.label, { color: colors.danger }]}>Couldn't add this. An admin can retry it.</Text> : null}
      </View>
      <View style={{ alignItems: 'flex-end', gap: space.xs }}>{children}</View>
    </View>
  );
}

function VideoRequests() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['requests', 'video'], queryFn: twuanflix.myVideoRequests, refetchInterval: 60_000 });
  if (q.isLoading) return <Loading />;
  if (q.error) return <LoadError retry={() => void q.refetch()} retrying={q.isRefetching} />;
  const list: VideoRequest[] = q.data?.requests ?? [];
  return (
    <ScrollView contentContainerStyle={readableColumn} refreshControl={<RefreshControl refreshing={q.isRefetching} onRefresh={() => void qc.invalidateQueries({ queryKey: ['requests'] })} tintColor={colors.accent} />}>
      <LimitLine kind="video" />
      {!list.length && <Message icon="film-outline" title="No movie or TV requests yet" detail="Search for something to watch and tap Request." />}
      {list.map((r) => (
        <Pressable key={r.id} style={styles.row} onPress={() => openRequestResult(r)}>
          <Artwork uri={r.posterUrl} size={52} style={{ height: 78 }} placeholderIcon="film-outline" />
          <View style={{ flex: 1 }}>
            <Text style={styles.title} numberOfLines={1}>{r.title}</Text>
            <Text style={type.label}>{[r.mediaType === 'movie' ? 'Movie' : 'TV show', r.year].filter(Boolean).join(' · ')}</Text>
          </View>
          <StatusBadge status={r.status === 'declined' || r.status === 'failed' ? r.status : VIDEO_STATUS[r.availability] ?? r.status} progress={r.progress} />
        </Pressable>
      ))}
    </ScrollView>
  );
}

type Action = 'approve' | 'retry' | 'decline' | 'cancel';
const ACTION_TITLE: Record<Action, string> = { approve: 'Approve', retry: 'Retry', decline: 'Decline', cancel: 'Cancel' };

/**
 * Approve / Decline / Retry / Cancel for one request (DESIGN.md §2): the tapped one shows loading
 * while the change is sent and the row's other actions wait. Decline and Cancel ask first.
 */
function RequestActions({ r, actions }: { r: MusicRequest; actions: Action[] }) {
  const qc = useQueryClient();
  const act = useMutation({
    mutationFn: async (action: Action) => {
      if (action === 'approve' || action === 'retry') await twuanflix.approveMusic(r.id);
      else if (action === 'decline') await twuanflix.declineMusic(r.id);
      else await twuanflix.cancelMusic(r.id);
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['requests'] }),
    onError: (err, action) => {
      const status = err instanceof TwuanflixError ? err.status : undefined;
      if (status === 409 || status === 404) {
        // Someone else got there first; show the list as it is now.
        void qc.invalidateQueries({ queryKey: ['requests'] });
        Alert.alert('This request already changed', 'The list has been refreshed.');
      } else if (status === undefined) {
        Alert.alert(`Couldn't ${ACTION_TITLE[action].toLowerCase()} this`, `Couldn't reach the ${APP_NAME} server. Check your connection and try again.`);
      } else {
        Alert.alert(`Couldn't ${ACTION_TITLE[action].toLowerCase()} this`, `Something went wrong on the ${APP_NAME} server. Try again in a moment.`);
      }
    },
  });

  const run = (action: Action) => {
    if (action === 'decline') {
      Alert.alert(`Decline ${r.title}?`, `${r.requestedBy} will see it as declined.`, [
        { text: 'Keep', style: 'cancel' },
        { text: 'Decline', style: 'destructive', onPress: () => act.mutate(action) },
      ]);
    } else if (action === 'cancel') {
      Alert.alert(`Cancel ${r.title}?`, 'Your request will be removed.', [
        { text: 'Keep', style: 'cancel' },
        { text: 'Cancel request', style: 'destructive', onPress: () => act.mutate(action) },
      ]);
    } else {
      act.mutate(action);
    }
  };

  return (
    <View style={{ flexDirection: 'row', gap: space.sm }}>
      {actions.map((a) => {
        const sending = act.isPending && act.variables === a;
        return (
          <Button
            key={a}
            title={ACTION_TITLE[a]}
            size="small"
            variant={a === 'decline' || a === 'cancel' ? 'danger' : 'secondary'}
            loading={sending}
            disabled={act.isPending && !sending}
            onPress={() => run(a)}
          />
        );
      })}
    </View>
  );
}

/**
 * One line per limit, in the invite form's words: "7 album requests left (10 a week)". Under the
 * ['requests'] key so it refreshes whenever requests do. Shows nothing when there's no limit.
 */
function LimitLine({ kind }: { kind: 'music' | 'video' }) {
  const q = useQuery({ queryKey: ['requests', 'limits'], queryFn: twuanflix.myLimits, staleTime: 60_000 });
  if (!q.data) return null;
  const per = (days?: number) => (days === 7 ? 'a week' : days === 30 ? 'a month' : days ? `every ${days} days` : 'in total');
  const phrase = (l: Limit | undefined, lead: string) => {
    if (!l || !l.limit) return null;
    return `${lead}${l.remaining ?? Math.max(0, l.limit - l.used)} left (${l.limit} ${per(l.days)})`;
  };
  const lines = (kind === 'music' ? [phrase(q.data.music, 'Album requests: ')] : [phrase(q.data.movie, 'Movies: '), phrase(q.data.tv, 'TV seasons: ')]).filter(Boolean);
  if (!lines.length) return null;
  return (
    <View style={styles.limits}>
      {lines.map((t) => (
        <Text key={t} style={type.label}>{t}</Text>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  limits: { paddingHorizontal: space.lg, paddingBottom: space.md, gap: space.xs },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.sm },
  title: type.rowTitle,
});

// If this screen crashes, show a fallback here instead of losing the whole app.
export { ErrorBoundary } from '../components/ScreenError';
