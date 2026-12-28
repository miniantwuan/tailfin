// "Your recap" (DESIGN.md "Recap"): a calm look back at what you've watched or played, from what
// Jellyfin already keeps (play counts and last-played dates).
import { useQuery } from '@tanstack/react-query';
import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { HorizontalRow, TileRow } from '../components/TileRow';
import { TrackRow } from '../components/TrackRow';
import { Artwork, Button, Chip, Loading, Message, ProgressBar, SectionHeader, Segmented, TextButton } from '../components/ui';
import { VideoTile } from '../components/VideoTile';
import { imageUrl, recap, videoImageUrl, type Item, type MusicRecap, type RecapPeriod, type RecapShow, type VideoRecap } from '../lib/jellyfin';
import { player, toTrack } from '../lib/player';
import { colors, radius, space, touch, type } from '../lib/theme';

export { ErrorBoundary } from '../components/ScreenError';

const PERIODS: { key: RecapPeriod; label: string }[] = [
  { key: 'month', label: 'This month' },
  { key: 'year', label: 'This year' },
  { key: 'all', label: 'All time' },
];

const fmt = (n: number) => Math.round(n).toLocaleString('en-US');

/**
 * One screen for both kinds, switched by a `Segmented` at the top (DESIGN.md "Recap"). `kind` is the side it
 * opens on: "video" from Watch or Library's Movies & TV side, "music" from anywhere else (the default).
 * `year` (from the yearly card) shows that whole year.
 */
export default function Recap() {
  const params = useLocalSearchParams<{ kind?: string; year?: string }>();
  const [kind, setKind] = useState<'music' | 'video'>(params.kind === 'video' ? 'video' : 'music');
  const year = params.year ? Number(params.year) : undefined;
  const [period, setPeriod] = useState<RecapPeriod>('year');
  // The yearly card opens a past year (in early January): count up to the end of that year.
  const now = year && year < new Date().getFullYear() ? new Date(year, 11, 31, 23, 59) : undefined;
  const q = useQuery({
    queryKey: ['recap', kind, period, year ?? 'now'],
    queryFn: (): Promise<VideoRecap | MusicRecap> => (kind === 'music' ? recap.music(period, now) : recap.video(period, now)),
    staleTime: 10 * 60_000,
  });
  const title = year && period === 'year' ? `Your ${year}` : 'Your recap';
  const periodWord = period === 'month' ? 'this month' : period === 'year' ? (year ? `in ${year}` : 'this year') : '';
  // A finished year can't still fill up: "Nothing watched in 2026", not "... yet".
  const ended = Boolean(year && year < new Date().getFullYear() && period === 'year');

  return (
    <>
      <Stack.Screen options={{ title }} />
      <ScrollView style={{ backgroundColor: colors.bg }} contentContainerStyle={{ paddingBottom: space.xxl, flexGrow: 1 }}>
        <View style={styles.kinds}>
          <Segmented
            label="Recap section"
            options={[
              { key: 'music', label: 'Music' },
              { key: 'video', label: 'Movies & TV' },
            ]}
            value={kind}
            onChange={setKind}
          />
        </View>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0, flexShrink: 0 }} contentContainerStyle={styles.periods}>
          <View accessibilityRole="radiogroup" accessibilityLabel="Period" style={{ flexDirection: 'row', gap: space.sm }}>
            {PERIODS.filter((p) => !(year && p.key === 'month')).map((p) => (
              <Chip key={p.key} label={p.key === 'year' && year ? String(year) : p.label} radio active={period === p.key} onPress={() => setPeriod(p.key)} />
            ))}
          </View>
        </ScrollView>
        {q.isLoading ? (
          <Loading />
        ) : q.isError ? (
          <Message
            title="Couldn't make your recap"
            detail="Check your connection to Jellyfin and try again."
            action={<Button title="Try again" variant="secondary" loading={q.isRefetching} onPress={() => q.refetch()} />}
          />
        ) : kind === 'music' ? (
          <MusicRecapView data={q.data as MusicRecap} periodWord={periodWord} ended={ended} onAllTime={period === 'all' ? undefined : () => setPeriod('all')} />
        ) : (
          <VideoRecapView data={q.data as VideoRecap} periodWord={periodWord} ended={ended} onAllTime={period === 'all' ? undefined : () => setPeriod('all')} />
        )}
      </ScrollView>
    </>
  );
}

function BigNumbers({ items }: { items: { value: string; label: string }[] }) {
  return (
    <View style={styles.numbers}>
      {items.map((n) => (
        <View key={n.label} style={{ flex: 1 }} accessible accessibilityLabel={`${n.value} ${n.label}`}>
          <Text style={type.title} adjustsFontSizeToFit numberOfLines={1}>
            {n.value}
          </Text>
          <Text style={type.label}>{n.label}</Text>
        </View>
      ))}
    </View>
  );
}

/** `onAllTime` is left out on All time itself, where there's nowhere further to look. */
function Empty({ what, detail, onAllTime }: { what: string; detail: string; onAllTime?: () => void }) {
  return <Message icon="stats-chart" title={what} detail={detail} action={onAllTime ? <TextButton title="See all time" onPress={onAllTime} /> : undefined} />;
}

/** "212 hours watched"; under an hour, "40 minutes watched". Plurals follow the number shown. */
function watchedTime(hours: number) {
  if (hours < 1) {
    const m = Math.round(hours * 60);
    return { value: fmt(m), label: m === 1 ? 'minute watched' : 'minutes watched' };
  }
  const h = Math.round(hours);
  return { value: fmt(h), label: h === 1 ? 'hour watched' : 'hours watched' };
}

function VideoRecapView({ data, periodWord, ended, onAllTime }: { data: VideoRecap; periodWord: string; ended?: boolean; onAllTime?: () => void }) {
  if (!data.episodes && !data.movies)
    return <Empty what={periodWord ? `Nothing watched ${periodWord}${ended ? '' : ' yet'}` : 'Nothing watched yet'} detail="Shows and movies you watch will show up here." onAllTime={onAllTime} />;
  return (
    <>
      <BigNumbers
        items={[
          watchedTime(data.hours),
          { value: fmt(data.episodes), label: data.episodes === 1 ? 'episode' : 'episodes' },
          { value: fmt(data.movies), label: data.movies === 1 ? 'movie' : 'movies' },
        ]}
      />
      {data.period !== 'all' && <Text style={styles.note}>Counts each episode or movie once, by when you last watched it.</Text>}
      {data.shows.length > 0 && (
        <>
          <SectionHeader title="Your shows" />
          {data.shows.map((s) => (
            <ShowRow key={s.series.Id} show={s} periodWord={data.period === 'all' ? '' : periodWord} />
          ))}
        </>
      )}
      {data.moviesWatched.length > 0 && (
        <>
          <SectionHeader title="Movies you watched" />
          <HorizontalRow data={data.moviesWatched} keyExtractor={(m) => m.Id} renderItem={(m) => <VideoTile item={m} />} />
        </>
      )}
      <TopGenres genres={data.topGenres} />
    </>
  );
}

function ShowRow({ show: s, periodWord }: { show: RecapShow; periodWord: string }) {
  // Month/year: what happened in the period, next to the all-time count. All time: the seasons watched.
  const lead = periodWord ? `${fmt(s.inPeriod)} ${periodWord}` : s.seasonsLabel;
  const meta = [lead, `${fmt(s.watched)} of ${fmt(s.total)} episodes`].filter(Boolean).join(' · ');
  const pct = `${s.percent.toFixed(1)}% watched`;
  // "S1–S8" reads as letters to a screen reader: say "seasons 1 to 8".
  const spoken = meta.replace(/S(\d+)–S(\d+)/, 'seasons $1 to $2').replace(/\bS(\d+)\b/, 'season $1');
  return (
    <Pressable
      onPress={() => router.push(`/watch/show/${s.series.Id}`)}
      accessibilityRole="button"
      accessibilityLabel={`${s.series.Name}, ${spoken}, ${pct}`}
      accessibilityHint="Opens the show"
      style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.surface }]}
    >
      <Artwork uri={videoImageUrl(s.series, 'poster', 104)} size={52} style={{ height: 78 }} placeholderIcon="tv-outline" />
      <View style={{ flex: 1 }}>
        <Text style={[type.body, { fontWeight: '600' }]} numberOfLines={1}>
          {s.series.Name}
        </Text>
        <Text style={type.label} numberOfLines={1}>
          {meta}
        </Text>
        <ProgressBar value={s.percent / 100} style={{ marginTop: space.sm }} />
        <Text style={[type.label, { marginTop: space.xs }]}>{pct}</Text>
      </View>
    </Pressable>
  );
}

function TopGenres({ genres }: { genres: { name: string; count: number }[] }) {
  if (!genres.length) return null;
  return (
    <>
      <SectionHeader title="Top genres" />
      {genres.map((g) => (
        <View key={g.name} style={styles.genre}>
          <Text style={[type.body, { flex: 1 }]}>{g.name}</Text>
          <Text style={type.label}>{`${fmt(g.count)} ${g.count === 1 ? 'title' : 'titles'}`}</Text>
        </View>
      ))}
    </>
  );
}

function MusicRecapView({ data, periodWord, ended, onAllTime }: { data: MusicRecap; periodWord: string; ended?: boolean; onAllTime?: () => void }) {
  if (!data.songs)
    return <Empty what={periodWord ? `Nothing played ${periodWord}${ended ? '' : ' yet'}` : 'Nothing played yet'} detail="Songs you play will show up here." onAllTime={onAllTime} />;
  const songs = data.topSongs.map(toTrack);
  const plays = (n: number) => `${fmt(n)} ${n === 1 ? 'play' : 'plays'}`;
  return (
    <>
      <BigNumbers
        items={[
          { value: fmt(data.minutes), label: Math.round(data.minutes) === 1 ? 'minute' : 'minutes' },
          { value: fmt(data.songs), label: data.songs === 1 ? 'song' : 'songs' },
          { value: fmt(data.artists), label: data.artists === 1 ? 'artist' : 'artists' },
        ]}
      />
      {data.period !== 'all' && <Text style={styles.note}>Counts each song once, by when you last played it; play counts are all time.</Text>}
      {data.topArtists.length > 0 && (
        <>
          <SectionHeader title="Top artists" />
          {data.topArtists.map((a) => (
            <Pressable
              key={a.id}
              onPress={() => router.push(`/artist/${a.id}`)}
              accessibilityRole="button"
              accessibilityLabel={`${a.name}, ${plays(a.plays)}`}
              accessibilityHint="Opens the artist"
              style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.surface }]}
            >
              <Artwork uri={imageUrl({ Id: a.id, ImageTags: a.imageTag ? { Primary: a.imageTag } : undefined } as Item, 104)} size={52} rounded placeholderIcon="person" />
              <View style={{ flex: 1 }}>
                <Text style={[type.body, { fontWeight: '600' }]} numberOfLines={1}>
                  {a.name}
                </Text>
                <Text style={type.label}>{plays(a.plays)}</Text>
              </View>
            </Pressable>
          ))}
        </>
      )}
      {songs.length > 0 && (
        <>
          <SectionHeader title="Top songs" />
          {songs.map((t, i) => (
            <TrackRow key={t.id} track={t} number={i + 1} subtitle={`${t.artist} · ${plays(data.topSongs[i].UserData?.PlayCount ?? 0)}`} onPress={() => player.play(songs, i, { source: 'Your recap' })} />
          ))}
        </>
      )}
      {data.topAlbums.length > 0 && (
        <>
          <SectionHeader title="Top albums" />
          <TileRow items={data.topAlbums} />
        </>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  kinds: { paddingHorizontal: space.lg, paddingTop: space.lg },
  periods: { gap: space.sm, paddingHorizontal: space.lg, paddingTop: space.md },
  numbers: { flexDirection: 'row', gap: space.md, paddingHorizontal: space.lg, marginTop: space.xl },
  note: { ...type.small, color: colors.textDim, paddingHorizontal: space.lg, marginTop: space.md },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.sm },
  genre: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: space.lg, minHeight: touch.min },
});
