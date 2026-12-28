import { APP_NAME } from '../../lib/brand';
import { useQuery } from '@tanstack/react-query';
import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Alert, Keyboard, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { MenuButton } from '../../components/AppMenu';
import { openItem } from '../../components/MediaTile';
import { openRequestResult, openVideo } from '../../lib/watch';
import { MusicRequestRow, RequestPill } from '../../components/MusicRequestRow';
import { StatusBadge } from '../../components/StatusBadge';
import { Artwork, Button, Chip, Loading, Message, SectionHeader, TextButton, TextField } from '../../components/ui';
import { twuanflix, type LibraryHit, type MusicResult, type VideoResult } from '../../lib/twuanflix';
import { imageUrl, music } from '../../lib/jellyfin';
import { player, toTrack } from '../../lib/player';
import { useSession } from '../../lib/session';
import { VIDEO_STATUS } from '../../lib/statusLabels';
import { colors, radius, space, type } from '../../lib/theme';

type Filter = 'all' | 'music' | 'video';
const FILTERS: { key: Filter; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'music', label: 'Music' },
  { key: 'video', label: 'Movies & TV' },
];
const ALL_LIMIT = 4;

function useDebounced(value: string, ms = 400) {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export default function Search() {
  const [text, setText] = useState('');
  const q = useDebounced(text.trim());
  const hasTwuanflix = useSession((s) => Boolean(s.session?.twuanflixUrl));

  // With a Twuanflix server: library + requestable movies/TV/music.
  // Without one: just the music library, straight from Jellyfin.
  const search = useQuery({
    queryKey: ['search', q, hasTwuanflix],
    enabled: q.length >= 2,
    queryFn: async () => {
      if (hasTwuanflix) return twuanflix.search(q);
      const res = await music.search(q);
      return {
        library: res.Items.map((i) => ({ id: i.Id, name: i.Name, type: i.Type, year: i.ProductionYear, artist: i.AlbumArtist ?? i.Artists?.[0], imageTag: i.ImageTags?.Primary })),
        video: [],
        music: [],
        errors: {},
      };
    },
  });

  const data = search.data;
  const allLibMusic = data?.library.filter((h) => ['MusicArtist', 'MusicAlbum', 'Audio', 'Playlist'].includes(h.type)) ?? [];
  // "the killers brightside" → the song itself goes first, not after every artist and album.
  const top = topResult(q, allLibMusic);
  const libMusic = top ? allLibMusic.filter((h) => h.id !== top.id) : allLibMusic;
  const libVideo = data?.library.filter((h) => h.type === 'Movie' || h.type === 'Series') ?? [];
  // Don't offer to request music that's already in Lidarr; best matches first, at most 3 artists.
  const rankedRequests = rankRequests(q, data?.music.filter((m) => !m.inLidarr) ?? []);
  // If nothing in the library is a clear match, the best thing to request can be the top result.
  const topRequest = !top && rankedRequests[0] && coversQuery(q, rankedRequests[0]) ? rankedRequests[0] : null;
  const requestableMusic = topRequest ? rankedRequests.slice(1) : rankedRequests;
  const videoResults = data?.video ?? [];

  // "All" shows a few of each kind, so movies and shows aren't buried under songs.
  const [filter, setFilter] = useState<Filter>('all');
  const showMusic = filter !== 'video';
  const showVideo = filter !== 'music';
  const cap = <T,>(list: T[]) => (filter === 'all' ? list.slice(0, ALL_LIMIT) : list);
  const seeAll = (count: number, to: Filter) =>
    filter === 'all' && count > ALL_LIMIT ? <TextButton title={`See all ${count}`} onPress={() => setFilter(to)} /> : undefined;
  // Which kinds of requestable things the server couldn't check this time (never its own keys or text).
  const failed = data?.errors ?? {};
  const missed = [failed.library && 'your library', failed.video && 'movies and shows', failed.music && 'music requests'].filter(Boolean) as string[];
  const unchecked = missed.length
    ? `Couldn't check ${missed.length > 1 ? `${missed.slice(0, -1).join(', ')} or ${missed[missed.length - 1]}` : missed[0]} right now.`
    : null;
  const visibleCount =
    (showMusic ? (top || topRequest ? 1 : 0) + libMusic.length + requestableMusic.length : 0) + (showVideo ? videoResults.length + libVideo.length : 0);

  return (
    <SafeAreaView edges={['top']} style={{ flex: 1, backgroundColor: colors.bg }}>
      <View style={{ padding: space.lg, paddingBottom: space.sm }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.sm }}>
          <MenuButton side="music" />
          <Text style={type.title}>Search</Text>
        </View>
        <TextField
          value={text}
          onChangeText={setText}
          placeholder={hasTwuanflix ? 'Songs, albums, artists, movies, shows' : 'Songs, albums, artists'}
          containerStyle={{ marginTop: space.md }}
          accessibilityLabel="Search"
          autoCapitalize="sentences"
          returnKeyType="search"
          clearButtonMode="while-editing"
        />
        {hasTwuanflix && (
          <View style={styles.filters}>
            {FILTERS.map((f) => (
              <Chip key={f.key} label={f.label} active={filter === f.key} onPress={() => setFilter(f.key)} />
            ))}
          </View>
        )}
      </View>

      {/* One scroll view for every state, so swiping down always closes the keyboard (even with an empty box). */}
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        alwaysBounceVertical
        contentContainerStyle={{ flexGrow: 1 }}
      >
      {q.length < 2 ? (
        <Pressable style={{ flex: 1 }} onPress={Keyboard.dismiss} accessible={false}>
          <Message
            icon="search"
            title="Find anything"
            detail={hasTwuanflix ? 'Search your library. If something is missing, request it from the results.' : `Add a ${APP_NAME} server in Settings to request new music, movies and shows.`}
          />
        </Pressable>
      ) : search.isLoading ? (
        <Loading />
      ) : search.error ? (
        <Message
          title="Couldn't search right now"
          detail="Check your connection and try again."
          action={<Button title="Try again" variant="secondary" loading={search.isRefetching} onPress={() => void search.refetch()} />}
        />
      ) : (
        <>
          {showMusic && (top || topRequest) && (
            <>
              <SectionHeader title="Top result" />
              {top ? <LibraryRow hit={top} /> : <MusicRequestRow result={topRequest!} />}
            </>
          )}

          {showMusic && libMusic.length > 0 && (
            <>
              <SectionHeader title="In your library" action={seeAll(libMusic.length, 'music')} />
              {cap(libMusic).map((h) => (
                <LibraryRow key={h.id} hit={h} />
              ))}
            </>
          )}

          {showVideo && videoResults.length > 0 && (
            <>
              <SectionHeader title="Movies & TV" action={seeAll(videoResults.length, 'video')} />
              {cap(videoResults).map((v) => (
                <VideoRow key={`${v.mediaType}-${v.tmdbId}`} result={v} />
              ))}
            </>
          )}

          {showVideo && libVideo.length > 0 && !videoResults.length && (
            <>
              <SectionHeader title="Movies & TV in your library" action={seeAll(libVideo.length, 'video')} />
              {cap(libVideo).map((h) => (
                <LibraryRow key={h.id} hit={h} />
              ))}
            </>
          )}

          {showMusic && requestableMusic.length > 0 && (
            <>
              <SectionHeader title="Request music" action={seeAll(requestableMusic.length, 'music')} />
              {cap(requestableMusic).map((m) => (
                <MusicRequestRow key={`${m.kind}-${m.foreignId}`} result={m} />
              ))}
            </>
          )}

          {unchecked && (
            <View style={styles.unchecked}>
              <Text style={type.label}>{unchecked}</Text>
              <TextButton title="Try again" onPress={() => void search.refetch()} />
            </View>
          )}

          {!visibleCount && (
            <Message
              title="No results"
              detail={filter === 'all' ? `Nothing found for “${q}”.` : `No ${filter === 'music' ? 'music' : 'movies or shows'} found for “${q}”. Try All.`}
            />
          )}
          <View style={{ height: space.xxl }} />
        </>
      )}
      </ScrollView>
    </SafeAreaView>
  );
}

// ---------- Top result ----------

const STOP_WORDS = new Set(['the', 'a', 'an', 'by', 'and', 'feat', 'ft', 'of', '&']);
const fold = (v: string) =>
  v
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ');
const words = (v: string) => fold(v).split(/\s+/).filter((w) => w && !STOP_WORDS.has(w));

/**
 * Picks the one library hit that clearly matches the whole search: every word
 * found in its name or artist. Songs whose title and artist together cover the
 * search rank highest (that's what "title + artist" searches mean), then exact
 * name matches. Returns null when nothing is a clear match.
 */
function topResult(query: string, hits: LibraryHit[]): LibraryHit | null {
  const q = words(query);
  if (!q.length) return null;
  let best: { hit: LibraryHit; score: number } | null = null;
  for (const hit of hits) {
    const name = words(hit.name);
    const artist = words(hit.artist ?? '');
    const has = (list: string[], w: string) => list.some((x) => x.startsWith(w));
    if (!q.every((w) => has(name, w) || has(artist, w))) continue;
    const inName = q.filter((w) => has(name, w)).length;
    const spansBoth = inName > 0 && inName < q.length;
    const exactName = name.join(' ') === q.join(' ');
    // An exact name match always wins ("taylor swift" → the artist, not a song with "Taylor" in it).
    // Among exact matches: artist, then album, then song.
    const typeRank = { MusicArtist: 3, MusicAlbum: 2, Audio: 1 }[hit.type] ?? 0;
    const score = exactName
      ? 100 + typeRank
      : (spansBoth && hit.type === 'Audio' ? 4 : 0) + (hit.type === 'Audio' ? 1 : 0) + inName / q.length;
    if (!best || score > best.score) best = { hit, score };
  }
  // Only promote a single-word search when the name matches exactly (e.g. an artist).
  if (best && q.length === 1 && words(best.hit.name).join(' ') !== q[0]) return null;
  return best?.hit ?? null;
}

// ---------- Ranking requestable music ----------

// Versions people usually don't mean when they search a song or album name.
const OFF_VERSION = /\b(remix|mashup|tribute|cover|karaoke|live|instrumental|medley|acoustic|bluegrass|lullaby|8-bit|re-?recorded|sped up|slowed)\b/i;
const MAX_REQUEST_ARTISTS = 3;

function requestScore(query: string, r: MusicResult): number {
  const q = words(query);
  if (!q.length) return 0;
  const title = words(r.title);
  const artist = words(r.artistName);
  const has = (list: string[], w: string) => list.some((x) => x.startsWith(w));
  const covered = q.filter((w) => has(title, w) || has(artist, w)).length / q.length;
  const inTitle = q.filter((w) => has(title, w)).length;
  const spansBoth = inTitle > 0 && inTitle < q.length && q.some((w) => has(artist, w));
  const exactTitle = title.join(' ') === q.join(' ');
  let score = covered * 10 + (spansBoth ? 6 : 0) + (exactTitle ? 3 : 0);
  if (OFF_VERSION.test(r.title) || (r.kind === 'album' && OFF_VERSION.test(r.artistName))) score -= 6;
  if (r.kind === 'album' && /^(album|single|ep)$/i.test(r.albumType ?? 'album')) score += 1;
  if (r.kind === 'artist' && r.imageUrl) score += 1; // the well-known act usually has a picture
  return score;
}

/** Best matches first (stable for ties, keeping Lidarr's order), and at most a few artists. */
function rankRequests(query: string, results: MusicResult[]): MusicResult[] {
  const ranked = results
    .map((r, i) => ({ r, i, score: requestScore(query, r) }))
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map((x) => x.r);
  let artists = 0;
  return ranked.filter((r) => r.kind !== 'artist' || ++artists <= MAX_REQUEST_ARTISTS);
}

/** Every search word appears in the result's title or artist, and it isn't a remix/tribute/etc. */
function coversQuery(query: string, r: MusicResult): boolean {
  const q = words(query);
  const all = [...words(r.title), ...words(r.artistName)];
  return q.length > 1 && q.every((w) => all.some((x) => x.startsWith(w))) && !OFF_VERSION.test(`${r.title} ${r.artistName}`);
}

const TYPE_LABEL: Record<string, string> = { MusicArtist: 'Artist', MusicAlbum: 'Album', Audio: 'Song', Playlist: 'Playlist', Movie: 'Movie', Series: 'TV show' };

function LibraryRow({ hit }: { hit: LibraryHit }) {
  const [starting, setStarting] = useState(false);
  const onPress = async () => {
    if (hit.type === 'Audio') {
      if (starting) return;
      setStarting(true);
      try {
        // Play the song now; radio from it is added after it by itself (radio.ts), shown in Up next.
        player.play([toTrack(await music.item(hit.id))]);
      } catch {
        Alert.alert("Couldn't start playback", 'Check your connection to Jellyfin and try again.');
      } finally {
        setStarting(false);
      }
    } else if (hit.type === 'Movie' || hit.type === 'Series') {
      openVideo({ Id: hit.id, Type: hit.type });
    } else {
      openItem({ Id: hit.id, Type: hit.type });
    }
  };
  return (
    <Pressable
      onPress={onPress}
      disabled={starting}
      accessibilityState={{ busy: starting }}
      style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.surface }, starting && { opacity: 0.4 }]}
    >
      <View>
        <Artwork
          uri={imageUrl({ Id: hit.id, ImageTags: hit.imageTag ? { Primary: hit.imageTag } : undefined }, 120)}
          size={52}
          rounded={hit.type === 'MusicArtist'}
        />
        {starting && <ActivityIndicator color={colors.text} style={StyleSheet.absoluteFill} />}
      </View>
      <View style={{ flex: 1 }}>
        <Text style={styles.rowTitle} numberOfLines={1}>{hit.name}</Text>
        <Text style={type.label} numberOfLines={1}>
          {[TYPE_LABEL[hit.type] ?? hit.type, hit.artist, hit.type === 'MusicArtist' ? null : hit.year].filter(Boolean).join(' · ')}
        </Text>
      </View>
    </Pressable>
  );
}

function VideoRow({ result }: { result: VideoResult }) {
  const status = VIDEO_STATUS[result.availability] ?? null;
  return (
    <Pressable
      onPress={() => openRequestResult(result)}
      style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.surface }]}
    >
      <Artwork uri={result.posterUrl} size={52} style={{ height: 78 }} placeholderIcon="film-outline" />
      <View style={{ flex: 1 }}>
        <Text style={styles.rowTitle} numberOfLines={1}>{result.title}</Text>
        <Text style={type.label}>{[result.mediaType === 'movie' ? 'Movie' : 'TV show', result.year].filter(Boolean).join(' · ')}</Text>
        {result.overview ? <Text style={[type.small, { color: colors.textDim }]} numberOfLines={2}>{result.overview}</Text> : null}
      </View>
      {status ? <StatusBadge status={status} progress={result.progress} /> : <RequestPill onPress={() => openRequestResult(result)} />}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  filters: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm, marginTop: space.md },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.sm },
  rowTitle: type.rowTitle,
  unchecked: { padding: space.lg, gap: space.sm, alignItems: 'flex-start' },
});

// If this screen crashes, show a fallback here instead of losing the whole app.
export { ErrorBoundary } from '../../components/ScreenError';
