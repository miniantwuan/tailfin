// "All artists" (DESIGN.md "Your music taste and the DJ" › Show all artists): every real artist in the
// library with the same rows as Your artists, in sections by genre family (the genre rows' order, A–Z
// within each, "More artists" last), filtered across all sections as the person types.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { SectionList, View } from 'react-native';
import { ArtistRow } from '../components/TasteRows';
import { Button, Loading, Message, SectionHeader, TextField } from '../components/ui';
import { GONE, saveChoice, saveFailed, toastSubject, TASTE_KEY } from '../lib/taste';
import { colors, readableColumn, space } from '../lib/theme';
import { showToast } from '../lib/toast';
import { twuanflix, type TasteArtist, type TasteArtistSection, type TasteChoice } from '../lib/twuanflix';

export { ErrorBoundary } from '../components/ScreenError';

/** The server's section for artists with no genre family; the app titles it (never "Other"). */
const NO_FAMILY = 'other';
const sectionTitle = (x: TasteArtistSection) => (x.key === NO_FAMILY ? 'More artists' : x.name);

function useDebounced(value: string, ms = 300) {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export default function AllArtists() {
  const [text, setText] = useState('');
  const q = useDebounced(text.trim());
  // Not paged: the server sends every artist at once, in sections by genre family (empty ones left out).
  const list = useQuery({ queryKey: ['taste', 'artists', q], queryFn: () => twuanflix.tasteArtists(q) });
  // Which families are on Dislike, for "Left out with Metal" (from the taste page, if it's loaded).
  const page = useQuery({ queryKey: TASTE_KEY, queryFn: twuanflix.taste, staleTime: 60_000 });
  const disliked = new Set([...(page.data?.genres ?? []), ...(page.data?.otherGenres ?? [])].filter((g) => g.choice === 'dislike').map((g) => g.key));
  const sections = (list.data?.sections ?? []).filter((x) => x.artists.length).map((x) => ({ key: x.key, title: sectionTitle(x), data: x.artists }));
  const artists = sections.flatMap((x) => x.data);

  const change = async (a: TasteArtist, value: TasteChoice, before: TasteChoice) => {
    try {
      await saveChoice({ kind: 'artist', id: a.id, name: a.name, value }, before);
      if (value === 'dislike')
        showToast(GONE.artist, {
          name: a.name,
          run: async () => {
            try {
              await saveChoice({ kind: 'artist', id: a.id, name: a.name, value: before }, 'dislike');
            } catch (err) {
              saveFailed();
              throw err;
            }
          },
        }, toastSubject({ kind: 'artist', name: a.name }));
    } catch {
      saveFailed();
    }
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <View style={{ paddingHorizontal: space.lg, paddingTop: space.lg }}>
        <TextField
          value={text}
          onChangeText={setText}
          placeholder="Search artists"
          accessibilityLabel="Search your artists"
          autoCapitalize="sentences"
          returnKeyType="search"
          clearButtonMode="while-editing"
        />
      </View>
      {list.isLoading ? (
        <Loading />
      ) : list.isError && !artists.length ? (
        <Message
          title="Couldn't load your artists"
          detail="Check your connection and try again."
          action={<Button title="Try again" variant="secondary" loading={list.isRefetching} onPress={() => list.refetch()} />}
        />
      ) : !artists.length ? (
        q ? (
          <Message icon="search" title={`No artists match “${q}”`} detail="Check the spelling, or try part of the name." />
        ) : (
          <Message icon="person-outline" title="No artists yet" detail="Artists show up here once their music is in your Jellyfin library." />
        )
      ) : (
        <SectionList
          sections={sections}
          keyExtractor={(a) => a.id}
          keyboardShouldPersistTaps="handled"
          stickySectionHeadersEnabled
          contentContainerStyle={[{ paddingBottom: space.xxl }, readableColumn]}
          ItemSeparatorComponent={Gap}
          // Sticky, on `bg`, so rows scrolling under it don't show through.
          renderSectionHeader={({ section }) => (
            <View style={{ backgroundColor: colors.bg }}>
              <SectionHeader title={section.title} />
            </View>
          )}
          renderItem={({ item }) => (
            <ArtistRow artist={item} inFamilySection familyLeftOut={Boolean(item.family && disliked.has(item.family.key))} onChange={(v, before) => change(item, v, before)} />
          )}
        />
      )}
    </View>
  );
}

const Gap = () => <View style={{ height: space.lg }} />;
