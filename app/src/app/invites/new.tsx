import { APP_NAME } from '../../lib/brand';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { Alert, ScrollView, Share, StyleSheet, Text, View } from 'react-native';
import { Button, Chip, FormHeading, Loading, Message, TextField } from '../../components/ui';
import { readableColumn, space, type } from '../../lib/theme';
import { inviteShareText, twuanflix, TwuanflixError, type NewInvite } from '../../lib/twuanflix';

type Choice<T> = { label: string; value: T };
const ACCOUNT: Choice<number | undefined>[] = [
  { label: 'Never expires', value: undefined },
  { label: '30 days', value: 30 },
  { label: '90 days', value: 90 },
  { label: '1 year', value: 365 },
];
const ALBUMS: Choice<number | undefined>[] = [
  { label: 'No limit', value: undefined },
  { label: '5 a week', value: 5 },
  { label: '10 a week', value: 10 },
  { label: '25 a week', value: 25 },
];
// Movie / TV limits go to Seerr as "N requests per rolling N days". "No limit" sends 0, which Seerr
// treats as unlimited even when it has a global limit (leaving it out would mean Seerr's default).
const VIDEO: Choice<{ limit?: number; days?: number }>[] = [
  { label: 'No limit', value: { limit: 0 } },
  { label: '3 a week', value: { limit: 3, days: 7 } },
  { label: '10 a month', value: { limit: 10, days: 30 } },
];

/** Create an invite link: who it's for, which libraries, how long the account lasts, request limits. */
export default function NewInviteScreen() {
  const qc = useQueryClient();
  const libraries = useQuery({ queryKey: ['admin', 'libraries'], queryFn: twuanflix.libraries });
  const [note, setNote] = useState('');
  const [libraryIds, setLibraryIds] = useState<string[]>([]);
  const [accountDays, setAccountDays] = useState<number | undefined>(undefined);
  const [albums, setAlbums] = useState<number | undefined>(10);
  const [movies, setMovies] = useState(VIDEO[0].value);
  const [tv, setTv] = useState(VIDEO[0].value);
  const [creating, setCreating] = useState(false);

  // Start with every library selected; the admin unticks what this person shouldn't see.
  useEffect(() => {
    if (libraries.data && !libraryIds.length) setLibraryIds(libraries.data.libraries.map((l) => l.id));
  }, [libraries.data]); // eslint-disable-line react-hooks/exhaustive-deps

  if (libraries.isLoading) return <Loading />;
  if (libraries.isError) {
    return (
      <Message
        title="Couldn't load your libraries"
        detail={
          libraries.error instanceof TwuanflixError && libraries.error.status === 503
            ? `Invites aren't set up on the ${APP_NAME} server yet. Add the Jellyfin admin key to its settings.`
            : `Couldn't reach the ${APP_NAME} server. Check your connection and try again.`
        }
        action={<Button title="Try again" variant="secondary" loading={libraries.isRefetching} onPress={() => libraries.refetch()} />}
      />
    );
  }

  const toggle = (id: string) => setLibraryIds((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]));

  const create = async () => {
    setCreating(true);
    try {
      const body: NewInvite = {
        note: note.trim() || undefined,
        libraryIds,
        accountDays,
        musicWeeklyLimit: albums,
        movieLimit: movies.limit,
        movieDays: movies.days,
        tvLimit: tv.limit,
        tvDays: tv.days,
      };
      const { url } = await twuanflix.createInvite(body);
      qc.invalidateQueries({ queryKey: ['invites'] });
      router.back();
      await Share.share({ message: inviteShareText(url) }).catch(() => undefined);
    } catch (err) {
      // Chosen by status, like the libraries error above; never the server's own text.
      const status = err instanceof TwuanflixError ? err.status : undefined;
      Alert.alert(
        "Couldn't create the invite",
        status === undefined
          ? `Couldn't reach the ${APP_NAME} server. Check your connection and try again.`
          : status === 503
            ? `Invites aren't set up on the ${APP_NAME} server yet. Add the Jellyfin admin key to its settings.`
            : status === 403
              ? 'Only admins can create invites.'
              : `Something went wrong on the ${APP_NAME} server. Try again in a moment.`,
      );
    } finally {
      setCreating(false);
    }
  };

  return (
    <ScrollView contentContainerStyle={[styles.container, readableColumn]} keyboardShouldPersistTaps="handled">
      <FormHeading title="Who's it for?" />
      <TextField
        value={note}
        onChangeText={setNote}
        placeholder="e.g. Aunt Sue"
        maxLength={80}
        autoCapitalize="words"
        accessibilityLabel="Who the invite is for"
        hint="Shown on their sign-up page."
      />

      <FormHeading title="What they can see" style={styles.heading} />
      <View style={styles.chips}>
        {libraries.data!.libraries.map((l) => (
          <Chip key={l.id} label={l.name} active={libraryIds.includes(l.id)} onPress={() => toggle(l.id)} />
        ))}
      </View>

      <FormHeading title="Account" style={styles.heading} />
      <ChoiceRow label="Account" choices={ACCOUNT} value={accountDays} onChange={setAccountDays} />
      <Text style={styles.hint}>When it runs out, the account is turned off, not deleted. You can extend it.</Text>

      <FormHeading title="Album requests" style={styles.heading} />
      <ChoiceRow label="Album requests" choices={ALBUMS} value={albums} onChange={setAlbums} />
      <Text style={styles.hint}>Requesting a whole artist ("Request every album") uses one request per album.</Text>

      <FormHeading title="Movie requests" style={styles.heading} />
      <ChoiceRow label="Movie requests" choices={VIDEO} value={movies} onChange={setMovies} same={(a, b) => a.limit === b.limit && a.days === b.days} />

      <FormHeading title="TV seasons" style={styles.heading} />
      <ChoiceRow label="TV seasons" choices={VIDEO} value={tv} onChange={setTv} same={(a, b) => a.limit === b.limit && a.days === b.days} />
      <Text style={styles.hint}>Each season counts as one request.</Text>

      <Button
        title="Create invite"
        icon="paper-plane-outline"
        onPress={create}
        loading={creating}
        disabled={!libraryIds.length}
        style={{ marginTop: space.xl }}
      />
      <Text style={styles.hint}>{libraryIds.length ? 'The link works once and expires in 7 days.' : 'Pick at least one library.'}</Text>
    </ScrollView>
  );
}

/** `label`: the group's FormHeading, so screen readers name the radiogroup. */
function ChoiceRow<T>({
  label,
  choices,
  value,
  onChange,
  same = (a, b) => a === b,
}: {
  label: string;
  choices: Choice<T>[];
  value: T;
  onChange: (v: T) => void;
  same?: (a: T, b: T) => boolean;
}) {
  return (
    <View style={styles.chips} accessibilityRole="radiogroup" accessibilityLabel={label}>
      {choices.map((c) => (
        <Chip key={c.label} label={c.label} radio active={same(c.value, value)} onPress={() => onChange(c.value)} />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { padding: space.lg, paddingBottom: space.xxl },
  heading: { marginTop: space.xl },
  hint: { ...type.label, marginTop: space.sm },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm },
});

// If this screen crashes, show a fallback here instead of losing the whole app.
export { ErrorBoundary } from '../../components/ScreenError';
