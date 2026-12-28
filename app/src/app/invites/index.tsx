import { APP_NAME } from '../../lib/brand';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { router } from 'expo-router';
import { Alert, RefreshControl, ScrollView, Share, StyleSheet, Text, View } from 'react-native';
import { Button, IconButton, Loading, Message, SectionHeader } from '../../components/ui';
import { colors, radius, readableColumn, space, type } from '../../lib/theme';
import { inviteShareText, twuanflix, TwuanflixError, type InvitedAccount, type Invite } from '../../lib/twuanflix';

// The icon (20pt) is centred in a 44pt box; this puts its right edge on the 16pt gutter.
const ROW_RIGHT_PADDING = space.lg - 12;
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

/** Admins: invite links (share or cancel unused ones) and the accounts they created (extend or turn back on). */
export default function InvitesScreen() {
  const qc = useQueryClient();
  const invites = useQuery({ queryKey: ['invites'], queryFn: twuanflix.invites });
  const accounts = useQuery({ queryKey: ['invites', 'accounts'], queryFn: twuanflix.accounts });
  const refresh = () => qc.invalidateQueries({ queryKey: ['invites'] });

  if (invites.isLoading || accounts.isLoading) return <Loading />;
  if (invites.isError && accounts.isError) {
    return (
      <Message
        title="Couldn't load invites"
        detail={
          invites.error instanceof TwuanflixError && invites.error.status === 503
            ? `Invites aren't set up on the ${APP_NAME} server yet. Add the Jellyfin admin key to its settings.`
            : `Couldn't reach the ${APP_NAME} server. Check your connection and try again.`
        }
        action={<Button title="Try again" variant="secondary" loading={invites.isRefetching} onPress={refresh} />}
      />
    );
  }

  const links = invites.data?.invites ?? [];
  const open = links.filter((i) => i.status === 'unused');
  const problems = links.filter((i) => i.problem);
  const people = accounts.data?.accounts ?? [];

  const revoke = (i: Invite) =>
    Alert.alert('Cancel this invite?', 'The link will stop working.', [
      { text: 'Keep it', style: 'cancel' },
      {
        text: 'Cancel invite',
        style: 'destructive',
        onPress: async () => {
          try {
            await twuanflix.revokeInvite(i.code);
            refresh();
          } catch {
            Alert.alert("Couldn't cancel the invite", 'Check your connection and try again.');
          }
        },
      },
    ]);

  // Android alerts show at most 3 buttons, so the longer choices are a second step.
  const extend = (a: InvitedAccount) =>
    Alert.alert(a.disabled ? `Turn ${a.name} back on?` : `Extend ${a.name}'s account?`, undefined, [
      { text: 'Cancel', style: 'cancel' },
      { text: a.disabled ? '30 days from today' : '30 more days', onPress: () => doExtend(a, 30) },
      { text: 'Longer…', onPress: () => extendLonger(a) },
    ]);
  const extendLonger = (a: InvitedAccount) =>
    Alert.alert(a.disabled ? `Turn ${a.name} back on for how long?` : `Extend ${a.name}'s account by how long?`, undefined, [
      { text: 'Cancel', style: 'cancel' },
      { text: a.disabled ? '1 year from today' : '1 more year', onPress: () => doExtend(a, 365) },
      { text: 'Never expires', onPress: () => doExtend(a, null) },
    ]);
  const doExtend = async (a: InvitedAccount, days: number | null) => {
    try {
      await twuanflix.extendAccount(a.userId, days);
      refresh();
    } catch {
      Alert.alert("Couldn't update the account", 'Check your connection and try again.');
    }
  };

  return (
    <ScrollView
      contentContainerStyle={[{ paddingBottom: space.xxl }, readableColumn]}
      refreshControl={<RefreshControl refreshing={invites.isRefetching} onRefresh={refresh} tintColor={colors.accent} />}
    >
      <View style={styles.top}>
        <Button title="Invite someone" icon="person-add-outline" onPress={() => router.push('/invites/new')} />
      </View>

      {problems.map((i) => (
        <View key={`problem-${i.code}`} style={styles.problem} accessibilityRole="alert">
          <Text style={[styles.title, { color: colors.warning }]}>{`Needs attention: ${i.note || i.usedByName || 'an invite'}`}</Text>
          <Text style={styles.sub}>{i.problem}</Text>
          <Button
            title="Done, I've deleted it"
            variant="secondary"
            onPress={() =>
              Alert.alert('Clear this note?', 'Only do this once the account is deleted in Jellyfin.', [
                { text: 'Not yet', style: 'cancel' },
                {
                  text: 'Clear',
                  onPress: async () => {
                    try {
                      await twuanflix.resolveInvite(i.code);
                      refresh();
                    } catch {
                      Alert.alert("Couldn't clear the note", 'Check your connection and try again.');
                    }
                  },
                },
              ])
            }
            style={{ marginTop: space.md, alignSelf: 'flex-start' }}
          />
        </View>
      ))}

      <SectionHeader title="Open invites" />
      {invites.isError ? (
        <Text style={styles.hint}>Couldn't load invites. Pull down to try again.</Text>
      ) : open.length ? (
        open.map((i) => (
          <View key={i.code} style={styles.row}>
            <View style={{ flex: 1, marginRight: space.sm }}>
              <Text style={styles.title} numberOfLines={1}>{i.note || `Invite from ${day(i.createdAt)}`}</Text>
              <Text style={styles.sub}>{`Link expires ${day(i.linkExpiresAt)}`}</Text>
            </View>
            <IconButton
              name="share-outline"
              label={`Share the invite for ${i.note || 'this person'}`}
              size={20}
              color={colors.textDim}
              onPress={() => Share.share({ message: inviteShareText(i.url) }).catch(() => undefined)}
            />
            <IconButton name="close" label={`Cancel the invite for ${i.note || 'this person'}`} size={20} color={colors.textDim} onPress={() => revoke(i)} />
          </View>
        ))
      ) : (
        <Text style={styles.hint}>No open invites. Tap Invite someone to make a link.</Text>
      )}

      <SectionHeader title="Invited people" />
      {accounts.isError ? (
        <Text style={styles.hint}>Couldn't load invited people. Pull down to try again.</Text>
      ) : people.length ? (
        people.map((a) => (
          <View key={a.userId} style={styles.row}>
            <View style={{ flex: 1, marginRight: space.sm }}>
              <Text style={styles.title} numberOfLines={1}>{a.name}</Text>
              <Text style={[styles.sub, a.disabled && { color: colors.warning }]}>
                {a.disabled ? 'Turned off: account ran out' : a.expiresAt ? `Expires ${day(a.expiresAt)}` : 'Never expires'}
                {a.musicWeeklyLimit ? ` · ${a.musicWeeklyLimit} albums a week` : ''}
              </Text>
              {a.seerrLinked === false && (
                <Text style={styles.sub}>Movie and TV requests aren't set up yet. {APP_NAME} keeps trying.</Text>
              )}
            </View>
            <IconButton
              name={a.disabled ? 'power' : 'calendar-outline'}
              label={a.disabled ? `Turn ${a.name} back on` : `Extend ${a.name}'s account`}
              size={20}
              color={colors.textDim}
              onPress={() => extend(a)}
            />
          </View>
        ))
      ) : (
        <Text style={styles.hint}>People who sign up with an invite show up here.</Text>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  top: { padding: space.lg },
  // No gap: each IconButton is already a full 44pt box.
  row: { flexDirection: 'row', alignItems: 'center', paddingLeft: space.lg, paddingRight: ROW_RIGHT_PADDING, paddingVertical: space.sm },
  title: { ...type.body, fontWeight: '500' },
  sub: { ...type.label, marginTop: space.xs },
  hint: { ...type.label, paddingHorizontal: space.lg },
  problem: { marginHorizontal: space.lg, marginBottom: space.md, padding: space.md, borderRadius: radius.md, backgroundColor: colors.surface },
});

// If this screen crashes, show a fallback here instead of losing the whole app.
export { ErrorBoundary } from '../../components/ScreenError';
