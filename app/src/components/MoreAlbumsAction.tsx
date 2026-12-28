// "More albums" on a library artist page: opens the requestable-artist page
// (every album from Lidarr/MusicBrainz, owned ones marked Added) so people can
// request the rest of an artist's music.
import { APP_NAME } from '../lib/brand';
import { router } from 'expo-router';
import { useState } from 'react';
import { Alert } from 'react-native';
import { music, type Item } from '../lib/jellyfin';
import { twuanflix } from '../lib/twuanflix';
import { LabeledIcon } from './ui';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Tags can hold several ids ("a;b" or "a/b"); keys can differ in case.
function firstId(ids: Record<string, string> | undefined, keys: string[]): string | null {
  if (!ids) return null;
  for (const [k, v] of Object.entries(ids)) {
    if (!keys.includes(k.toLowerCase())) continue;
    const id = v.split(/[;/,\s]+/).find((x) => UUID.test(x));
    if (id) return id.toLowerCase();
  }
  return null;
}

/**
 * MusicBrainz artist id: from the artist in Jellyfin; else from one of their solo
 * albums (Jellyfin copies the album artist's id from the songs); else by name
 * through the request search.
 */
async function musicBrainzId(artist: Item): Promise<string | null> {
  const own = firstId(artist.ProviderIds, ['musicbrainzartist', 'musicbrainzalbumartist']);
  if (own) return own;
  try {
    const albums = (await music.artistAlbumIds(artist.Id)).Items;
    const solo = albums.filter((a) => (a.AlbumArtists?.length ?? 1) === 1);
    for (const album of [...solo, ...albums]) {
      const id = firstId(album.ProviderIds, ['musicbrainzalbumartist']);
      if (id) return id;
    }
  } catch {
    // fall through to the name search
  }
  const res = await twuanflix.search(artist.Name);
  const name = artist.Name.trim().toLowerCase();
  const match = res.music.find((m) => m.kind === 'artist' && m.title.trim().toLowerCase() === name);
  return match?.foreignId ?? null;
}

export function MoreAlbumsAction({ artist }: { artist: Item }) {
  const [loading, setLoading] = useState(false);
  const open = async () => {
    setLoading(true);
    try {
      const id = await musicBrainzId(artist);
      if (id) router.push(`/music-artist/${id}`);
      else Alert.alert("Couldn't find more albums", `Music search doesn't know ${artist.Name} yet. Try searching for an album by name instead.`);
    } catch {
      Alert.alert("Couldn't load more albums", `Check your connection to the ${APP_NAME} server and try again.`);
    } finally {
      setLoading(false);
    }
  };
  return <LabeledIcon icon="add-circle-outline" label="Request more" loading={loading} onPress={open} />;
}
