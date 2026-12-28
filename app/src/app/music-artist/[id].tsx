// An artist who isn't in the library yet: their albums from Lidarr, so people
// can request just the one they want instead of everything.
import { useQuery } from '@tanstack/react-query';
import { useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { MusicRequestRow, useMusicRequest } from '../../components/MusicRequestRow';
import { StatusBadge } from '../../components/StatusBadge';
import { Artwork, Button, Loading, Message, SectionHeader, TextButton } from '../../components/ui';
import { twuanflix, type MusicResult } from '../../lib/twuanflix';
import { colors, space, type } from '../../lib/theme';

// Roughly what fits in 3 lines on a phone; shorter bios show in full with no More link.
const BIO_PREVIEW_CHARS = 160;

// Lidarr's release types, grouped into the sections people expect.
const GROUPS: { title: string; types: string[] }[] = [
  { title: 'Albums', types: ['album'] },
  { title: 'EPs', types: ['ep'] },
  { title: 'Singles', types: ['single'] },
  { title: 'Live', types: ['live'] },
  { title: 'Compilations', types: ['compilation'] },
];

export default function RequestableArtist() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const q = useQuery({ queryKey: ['musicArtist', id], queryFn: () => twuanflix.musicArtist(id) });
  const artistRequest = useArtistRequest(q.data?.artist);

  if (q.isLoading) return <Loading />;
  if (q.error || !q.data) {
    return (
      <Message
        title="Couldn't load this artist"
        detail="Music search may be slow right now. Try again in a minute."
        action={<Button title="Try again" variant="secondary" loading={q.isRefetching} onPress={() => q.refetch()} />}
      />
    );
  }

  const { artist, albums, incomplete } = q.data;
  const kind = (a: MusicResult) => {
    const secondary = (a.secondaryTypes ?? []).map((t) => t.toLowerCase());
    if (secondary.includes('live')) return 'live';
    if (secondary.includes('compilation')) return 'compilation';
    if (secondary.length) return 'other';
    return (a.albumType ?? 'album').toLowerCase();
  };
  const sections = [
    ...GROUPS.map((g) => ({ title: g.title, items: albums.filter((a) => g.types.includes(kind(a))) })),
    { title: 'Other releases', items: albums.filter((a) => !GROUPS.some((g) => g.types.includes(kind(a)))) },
  ].filter((s) => s.items.length);

  return (
    <ScrollView>
      <Header artist={artist} albumCount={albums.length} request={artistRequest} />
      {incomplete && (
        <Text style={styles.note}>Music search is slow right now, so this may not be every album. Check back later for the full list.</Text>
      )}
      {sections.map((s) => (
        <View key={s.title}>
          <SectionHeader title={s.title} />
          {s.items.map((a) => (
            <MusicRequestRow
              key={a.foreignId}
              result={a}
              showArtist={false}
              quiet
              // Only a request made from this page covers every album; "added" on the artist doesn't.
              coveredBy={artistRequest.status !== 'added' ? artistRequest.status : null}
              disabled={artistRequest.busy}
            />
          ))}
        </View>
      ))}
      {!albums.length && <Message icon="disc-outline" title="No albums found" detail="You can still request the artist, and new releases will be picked up." />}
      <View style={{ height: space.xxl }} />
    </ScrollView>
  );
}

// Hooks can't wait for data, so request state starts from a placeholder until the artist loads.
const PLACEHOLDER: MusicResult = { kind: 'artist', foreignId: '', title: '', artistName: '', foreignArtistId: '', inLidarr: false };
function useArtistRequest(artist?: MusicResult) {
  return useMusicRequest(artist ?? PLACEHOLDER);
}

function Header({
  artist,
  albumCount,
  request,
}: {
  artist: MusicResult & { overview?: string };
  albumCount: number;
  request: ReturnType<typeof useMusicRequest>;
}) {
  const { status, busy, confirm } = request;
  const [bioOpen, setBioOpen] = useState(false);
  return (
    <View style={styles.header}>
      <Artwork uri={artist.imageUrl} size={180} rounded />
      <Text style={[type.title, { marginTop: space.lg, textAlign: 'center' }]}>{artist.title}</Text>
      <Text style={type.label}>
        {[artist.disambiguation, artist.inLidarr ? null : 'Not in your library yet', albumCount ? `${albumCount} releases` : null].filter(Boolean).join(' · ')}
      </Text>
      {status && status !== 'added' ? (
        // Just requested from this page: nothing left to tap, so show what happened (DESIGN.md §5).
        <StatusBadge status={status} style={{ marginTop: space.lg }} />
      ) : artist.inLidarr ? (
        <Text style={[type.label, { textAlign: 'center', marginTop: space.lg }]}>Someone already asked for this artist. Request any album that isn't added yet.</Text>
      ) : (
        <>
          <Button
            title="Request every album"
            icon="download"
            loading={busy}
            onPress={confirm}
            style={{ marginTop: space.lg, alignSelf: 'stretch' }}
          />
          <Text style={[type.label, { textAlign: 'center', marginTop: space.sm }]}>Or request a single album below.</Text>
        </>
      )}
      {artist.overview ? (
        <View style={{ alignSelf: 'stretch', marginTop: space.lg, gap: space.xs }}>
          <Text style={styles.bio} numberOfLines={bioOpen ? undefined : 3}>
            {artist.overview}
          </Text>
          {artist.overview.length > BIO_PREVIEW_CHARS && (
            <TextButton title={bioOpen ? 'Less' : 'More'} onPress={() => setBioOpen(!bioOpen)} />
          )}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  header: { alignItems: 'center', padding: space.lg },
  note: { ...type.label, paddingHorizontal: space.lg, textAlign: 'center' },
  bio: { ...type.label, lineHeight: 20, color: colors.textDim },
});

// If this screen crashes, show a fallback here instead of losing the whole app.
export { ErrorBoundary } from '../../components/ScreenError';
