import { useQuery } from "@tanstack/react-query";
import { Stack, useLocalSearchParams } from "expo-router";
import { useMemo, useState } from "react";
import { FlatList, ScrollView, useWindowDimensions, View } from "react-native";
import { Button, Chip, Loading, Message } from "../../../components/ui";
import { VideoTile } from "../../../components/VideoTile";
import { categoriesFor } from "../../../lib/categories";
import { useCategoryAssignments } from "../../../lib/videoCategories";
import { video } from "../../../lib/jellyfin";
import { isKind, sortVideos, VIDEO_KINDS, VIDEO_LIST_SORTS, type VideoKind, type VideoListSort } from "../../../lib/videoSort";
import { space } from "../../../lib/theme";

export { ErrorBoundary } from "../../../components/ScreenError";

/** "See all" on a Watch category row: its movies and shows together, with sort chips. */
export default function VideoCategory() {
  const { key, name } = useLocalSearchParams<{ key: string; name?: string }>();
  const [sort, setSort] = useState<VideoListSort>("name");
  const [kind, setKind] = useState<VideoKind>("all");
  const { width } = useWindowDimensions();
  const columns = width > 1000 ? 7 : width > 600 ? 5 : 3;
  const tile = (width - space.lg * 2 - space.md * (columns - 1)) / columns;
  const catalog = useQuery({
    queryKey: ["video", "catalog"],
    queryFn: () => video.catalog(),
    staleTime: 30 * 60_000,
  });
  const { assigned } = useCategoryAssignments();
  const items = useMemo(() => {
    const inCat = (catalog.data ?? []).filter(
      (i) => isKind(i, kind) && categoriesFor(i, assigned).some((c) => c.key === key),
    );
    return sortVideos(inCat, sort, key);
  }, [catalog.data, key, sort, kind, assigned]);
  return (
    <>
      <Stack.Screen options={{ title: name ?? "" }} />
      <FlatList
        key={columns}
        data={items}
        numColumns={columns}
        keyExtractor={(i) => i.Id}
        ListHeaderComponent={
          <View>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={{ marginHorizontal: -space.lg }}
              contentContainerStyle={{
                gap: space.sm,
                paddingHorizontal: space.lg,
                paddingBottom: space.sm,
              }}
            >
              <View
                accessibilityRole="radiogroup"
                accessibilityLabel="Movies or shows"
                style={{ flexDirection: "row", gap: space.sm }}
              >
                {VIDEO_KINDS.map((k) => (
                  <Chip
                    key={k.key}
                    label={k.label}
                    radio
                    active={kind === k.key}
                    onPress={() => setKind(k.key)}
                  />
                ))}
              </View>
            </ScrollView>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={{ marginHorizontal: -space.lg }}
              contentContainerStyle={{
                gap: space.sm,
                paddingHorizontal: space.lg,
                paddingBottom: space.md,
              }}
            >
              <View
                accessibilityRole="radiogroup"
                accessibilityLabel="Sort by"
                style={{ flexDirection: "row", gap: space.sm }}
              >
                {VIDEO_LIST_SORTS.map((s) => (
                  <Chip
                    key={s.key}
                    label={s.label}
                    radio
                    active={sort === s.key}
                    onPress={() => setSort(s.key)}
                  />
                ))}
              </View>
            </ScrollView>
          </View>
        }
        ListEmptyComponent={
          catalog.isLoading ? (
            <Loading />
          ) : catalog.isError ? (
            <Message
              title="Couldn't load these movies and shows"
              detail="Check your connection to Jellyfin and try again."
              action={
                <Button
                  title="Try again"
                  variant="secondary"
                  loading={catalog.isRefetching}
                  onPress={() => catalog.refetch()}
                />
              }
            />
          ) : (
            <Message
              icon={kind === "shows" ? "tv-outline" : "film-outline"}
              title={
                kind === "movies"
                  ? "No movies here yet"
                  : kind === "shows"
                    ? "No shows here yet"
                    : "Nothing here yet"
              }
              detail={`${kind === "movies" ? "Movies" : kind === "shows" ? "Shows" : "Movies and shows"} in this category will show up here.`}
            />
          )
        }
        columnWrapperStyle={{ gap: space.md }}
        contentContainerStyle={{ padding: space.lg, gap: space.lg }}
        renderItem={({ item }) => <VideoTile item={item} width={tile} />}
      />
    </>
  );
}
