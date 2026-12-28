// Library › Movies & TV › Downloads (DESIGN.md §2 "Video downloads"): downloads still on their way, then
// downloaded movies and shows (a show opens its downloaded episodes in order). Reads only the phone's own
// list, so it works with no connection.
import { Ionicons } from './Icon';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { formatBytes } from '../lib/downloads';
import type { VideoItem } from '../lib/jellyfin';
import { colors, space, type } from '../lib/theme';
import {
  confirmRemoveAllVideoDownloads,
  downloadA11yState,
  downloadingAlert,
  downloadPercent,
  downloadStatusText,
  resumeVideoDownload,
} from '../lib/videoDownloadActions';
import { useVideoDownloads, type VideoDownload } from '../lib/videoDownloads';
import { openVideoMenu, runVideoAction, videoActions, type VideoMenuContext } from '../lib/videoMenu';
import { playVideo } from '../lib/watch';
import { Artwork, Button, Message, ProgressBar, SectionHeader, TextButton } from './ui';
import { videoTitles } from './VideoTile';

const POSTER_W = 52;
const POSTER_H = 78;
const STILL_W = 96;

type Row =
  | { kind: 'header'; key: string; title: string }
  | { kind: 'progress'; key: string; d: VideoDownload }
  | { kind: 'movie'; key: string; d: VideoDownload }
  | { kind: 'show'; key: string; seriesId: string; name: string; episodes: VideoDownload[] }
  | { kind: 'episode'; key: string; d: VideoDownload };

const sizeOf = (d: VideoDownload) => d.bytesTotal || d.bytesDownloaded || d.sizeBytes;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const episodeOrder = (a: VideoDownload, b: VideoDownload) =>
  (a.item.ParentIndexNumber ?? 0) - (b.item.ParentIndexNumber ?? 0) || (a.item.IndexNumber ?? 0) - (b.item.IndexNumber ?? 0);

export function VideoDownloadsList() {
  const downloads = useVideoDownloads((s) => s.downloads);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const all = Object.values(downloads);
  const unfinished = all.filter((d) => d.state !== 'done').sort((a, b) => a.addedAt - b.addedAt);
  const done = all.filter((d) => d.state === 'done');
  const movies = done.filter((d) => d.item.Type !== 'Episode').sort((a, b) => a.item.Name.localeCompare(b.item.Name));
  const episodes = done.filter((d) => d.item.Type === 'Episode');
  const shows = new Map<string, VideoDownload[]>();
  for (const e of episodes) {
    const k = e.item.SeriesId ?? e.item.SeriesName ?? e.itemId;
    shows.set(k, [...(shows.get(k) ?? []), e]);
  }
  const showList = [...shows.entries()]
    .map(([seriesId, eps]) => ({ seriesId, name: eps[0].item.SeriesName ?? eps[0].item.Name, episodes: eps.sort(episodeOrder) }))
    .sort((a, b) => a.name.localeCompare(b.name));

  if (!all.length) {
    return <Message icon="arrow-down-circle-outline" title="No downloads yet" detail="Download a movie or episode to watch it without a connection." />;
  }

  const rows: Row[] = [];
  if (unfinished.length) {
    rows.push({ kind: 'header', key: 'h-progress', title: 'Downloading' });
    for (const d of unfinished) rows.push({ kind: 'progress', key: `p-${d.itemId}`, d });
  }
  if (movies.length) {
    rows.push({ kind: 'header', key: 'h-movies', title: 'Movies' });
    for (const d of movies) rows.push({ kind: 'movie', key: `m-${d.itemId}`, d });
  }
  if (showList.length) {
    rows.push({ kind: 'header', key: 'h-shows', title: 'Shows' });
    for (const s of showList) {
      rows.push({ kind: 'show', key: `s-${s.seriesId}`, ...s });
      if (open[s.seriesId]) for (const d of s.episodes) rows.push({ kind: 'episode', key: `e-${d.itemId}`, d });
    }
  }
  const onPhone = all.reduce((n, d) => n + (d.state === 'done' ? sizeOf(d) : d.bytesDownloaded), 0);
  const summary = [
    movies.length ? plural(movies.length, 'movie', 'movies') : undefined,
    episodes.length ? plural(episodes.length, 'episode', 'episodes') : undefined,
    `${formatBytes(onPhone)} on this phone`,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <FlatList
      data={rows}
      keyExtractor={(r) => r.key}
      ListHeaderComponent={<Text style={[type.label, styles.summary]}>{summary}</Text>}
      renderItem={({ item: r }) => {
        switch (r.kind) {
          case 'header':
            return <SectionHeader title={r.title} />;
          case 'progress':
            return <ProgressRow d={r.d} />;
          case 'movie':
            return <DoneRow d={r.d} />;
          case 'episode':
            return <DoneRow d={r.d} episode />;
          case 'show':
            return (
              <ShowRow
                name={r.name}
                episodes={r.episodes}
                open={Boolean(open[r.seriesId])}
                onPress={() => setOpen((o) => ({ ...o, [r.seriesId]: !o[r.seriesId] }))}
              />
            );
        }
      }}
      ListFooterComponent={
        <View style={{ alignItems: 'center', paddingVertical: space.xl }}>
          <TextButton title="Remove all video downloads" danger onPress={confirmRemoveAllVideoDownloads} />
        </View>
      }
    />
  );
}

/** The saved picture: a still for episodes, a poster for movies and shows. */
function SavedImage({ d, shape }: { d: VideoDownload; shape: 'poster' | 'still' }) {
  const uri = shape === 'still' ? d.images.still ?? d.images.backdrop : d.images.poster ?? d.images.backdrop;
  const icon = d.item.Type === 'Movie' ? 'film-outline' : 'tv-outline';
  return shape === 'still' ? (
    <Artwork uri={uri} size={STILL_W} style={{ height: (STILL_W * 9) / 16 }} placeholderIcon={icon} />
  ) : (
    <Artwork uri={uri} size={POSTER_W} style={{ height: POSTER_H }} placeholderIcon={icon} />
  );
}

/** Screen-reader actions for a row: the video menu's, plus any inline button's. */
function useRowActions(item: VideoItem, extra: { label: string; run: () => unknown }[] = [], context?: VideoMenuContext) {
  const qc = useQueryClient();
  const menu = videoActions(item, qc, context);
  return {
    accessibilityActions: [...extra, ...menu].map((x) => ({ name: x.label, label: x.label })),
    onAccessibilityAction: (ev: { nativeEvent: { actionName: string } }) => {
      const x = extra.find((y) => y.label === ev.nativeEvent.actionName);
      if (x) return x.run();
      const m = menu.find((y) => y.label === ev.nativeEvent.actionName);
      if (m) runVideoAction(m);
    },
  };
}

function ProgressRow({ d }: { d: VideoDownload }) {
  const { title, subtitle } = videoTitles(d.item);
  const stopped = d.state === 'paused' || d.state === 'failed';
  const resume = { label: d.state === 'failed' ? 'Try again' : 'Resume', run: () => resumeVideoDownload(d.itemId) };
  const a11y = useRowActions(d.item, stopped ? [resume] : []);
  const name = d.item.Type === 'Episode' ? [title, subtitle].filter(Boolean).join(', ') : title;
  const hint =
    d.state === 'paused' ? 'Resume or cancel the download' : d.state === 'failed' ? 'Try again or cancel the download' : 'Pause or cancel the download';
  return (
    <Pressable
      onPress={() => downloadingAlert(d, title)}
      onLongPress={() => openVideoMenu(d.item)}
      accessibilityRole="button"
      accessibilityLabel={[name, downloadA11yState(d), stopped ? undefined : downloadStatusText(d).split(' · ')[1]].filter(Boolean).join(', ')}
      accessibilityHint={hint}
      {...a11y}
      style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.surface }]}
    >
      {/* Every downloading row has the same poster-sized image (an episode shows its show's poster). */}
      <SavedImage d={d} shape="poster" />
      <View style={{ flex: 1, gap: space.xs }}>
        <Text style={type.rowTitle} numberOfLines={1}>
          {title}
        </Text>
        {subtitle && d.item.Type === 'Episode' ? (
          <Text style={type.label} numberOfLines={1}>
            {subtitle}
          </Text>
        ) : null}
        <ProgressBar value={downloadPercent(d) / 100} style={{ marginTop: space.xs }} />
        <Text style={type.label} numberOfLines={1}>
          {downloadStatusText(d)}
        </Text>
      </View>
      {stopped && (
        <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <Button title={resume.label} size="small" variant="secondary" onPress={resume.run} />
        </View>
      )}
    </Pressable>
  );
}

function DoneRow({ d, episode = false }: { d: VideoDownload; episode?: boolean }) {
  const a11y = useRowActions(d.item);
  const { title, subtitle } = videoTitles(d.item);
  // An episode under its show reads "S1 · E2 · Title"; a movie its own title.
  const line = episode ? subtitle ?? d.item.Name : title;
  const size = formatBytes(sizeOf(d));
  const removed = d.serverState === 'removed';
  return (
    <Pressable
      onPress={() => playVideo(d.item)}
      onLongPress={() => openVideoMenu(d.item)}
      accessibilityRole="button"
      accessibilityLabel={[line, size, removed ? 'No longer on the server' : undefined].filter(Boolean).join(', ')}
      accessibilityHint="Plays from this phone"
      {...a11y}
      style={({ pressed }) => [styles.row, episode && styles.episode, pressed && { backgroundColor: colors.surface }]}
    >
      <SavedImage d={d} shape={episode ? 'still' : 'poster'} />
      <View style={{ flex: 1, gap: space.xs }}>
        <Text style={type.rowTitle} numberOfLines={2}>
          {line}
        </Text>
        <Text style={type.label}>{size}</Text>
        {removed ? <Text style={type.label}>No longer on the server</Text> : null}
      </View>
    </Pressable>
  );
}

function ShowRow({ name, episodes, open, onPress }: { name: string; episodes: VideoDownload[]; open: boolean; onPress: () => void }) {
  const bytes = episodes.reduce((n, d) => n + sizeOf(d), 0);
  const meta = `${plural(episodes.length, 'episode', 'episodes')} · ${formatBytes(bytes)}`;
  // The show itself, from what its episodes saved (works offline): its menu adds "Remove downloads".
  const e = episodes[0].item;
  const show = { ...e, Id: e.SeriesId ?? e.Id, Name: name, Type: 'Series', UserData: undefined, IndexNumber: undefined, ParentIndexNumber: undefined } as VideoItem;
  const a11y = useRowActions(show, [], 'downloadedShow');
  return (
    <Pressable
      onPress={onPress}
      onLongPress={() => openVideoMenu(show, 'downloadedShow')}
      {...a11y}
      accessibilityRole="button"
      accessibilityLabel={`${name}, ${meta}`}
      accessibilityState={{ expanded: open }}
      accessibilityHint={open ? 'Hides its episodes' : 'Shows its downloaded episodes'}
      style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.surface }]}
    >
      <SavedImage d={episodes[0]} shape="poster" />
      <View style={{ flex: 1, gap: space.xs }}>
        <Text style={type.rowTitle} numberOfLines={1}>
          {name}
        </Text>
        <Text style={type.label}>{meta}</Text>
      </View>
      <Ionicons name={open ? 'chevron-up' : 'chevron-down'} size={20} color={colors.textDim} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  summary: { paddingHorizontal: space.lg, paddingBottom: space.sm },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.sm },
  // Episodes sit under their show, lined up with its title.
  episode: { paddingLeft: space.lg + POSTER_W + space.md },
});
