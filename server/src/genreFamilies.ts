// Library › Genres, worked out on the server so genre rules can change with a server update alone, no
// app build. Families come from genreBook.ts (the one place that decides them): every artist gets one
// family, and their albums follow it unless an album's own tags and MusicBrainz agree it's another.
import type { TwuanflixUser } from './jellyfin.js';
import { albumFamilyNow, artistFamilyNow, lookUpGenres, releaseGroupOf, type BookAlbum, type BookArtist } from './genreBook.js';
import { familyOf, type GenreFamily } from './genres.js';
import { jellyfin } from './mixes.js';

interface AlbumRow {
  Id: string;
  Name: string;
  Type?: string;
  AlbumArtist?: string;
  AlbumArtists?: { Id: string; Name: string }[];
  ProductionYear?: number;
  ImageTags?: Record<string, string>;
  Genres?: string[];
  GenreItems?: { Id: string; Name: string }[];
  ProviderIds?: Record<string, string>;
}

export interface GenreFamilyResult {
  key: string;
  name: string;
  genreIds: string[];
  albumCount: number;
  artistCount: number;
  collage: { id: string; imageTag: string }[];
  /** The family's albums, A–Z, with what an album tile needs. */
  albums: Omit<AlbumRow, 'Genres' | 'GenreItems'>[];
  /** Its album artists, most albums in the family first. */
  artists: { Id: string; Name: string; Type: 'MusicArtist' }[];
}

const PAGE = 500;
const TTL_MS = 30 * 60_000;
const cache = new Map<string, { at: number; data: GenreFamilyResult[] }>();

/** Forget everyone's families (the librarian just re-tagged albums). */
export function clearGenreFamilies() {
  cache.clear();
}

const norm = (id: string) => id.replace(/-/g, '').toLowerCase();
/** The album artist's MusicBrainz id (Jellyfin ProviderIds.MusicBrainzAlbumArtist; the first of several). */
const albumArtistMbid = (al: AlbumRow) => {
  const v = Object.entries(al.ProviderIds ?? {}).find(([k]) => k.toLowerCase() === 'musicbrainzalbumartist')?.[1];
  const first = v?.split(/[;/]/)[0]?.trim();
  return first && /^[0-9a-f-]{36}$/i.test(first) ? first : undefined;
};
const various = (name?: string) => /^various artists$/i.test(name ?? '');

async function allAlbums(user: TwuanflixUser): Promise<AlbumRow[]> {
  const get = jellyfin(user);
  const page = (start: number) =>
    get<{ Items?: AlbumRow[]; TotalRecordCount?: number }>('/Items', {
      IncludeItemTypes: 'MusicAlbum',
      Recursive: 'true',
      Fields: 'Genres,ProviderIds',
      SortBy: 'SortName',
      EnableUserData: 'false',
      ImageTypeLimit: '1',
      EnableImageTypes: 'Primary',
      StartIndex: String(start),
      Limit: String(PAGE),
      EnableTotalRecordCount: start === 0 ? 'true' : 'false',
    });
  const first = await page(0);
  const rows = [...(first.Items ?? [])];
  const total = Math.min(first.TotalRecordCount ?? rows.length, 50_000);
  for (let start = PAGE; start < total; start += PAGE * 4) {
    const pages = await Promise.all([0, 1, 2, 3].map((k) => start + k * PAGE).filter((n) => n < total).map(page));
    for (const p of pages) rows.push(...(p.Items ?? []));
  }
  return rows;
}

export async function genreFamiliesFor(user: TwuanflixUser, minAlbums = 3): Promise<GenreFamilyResult[]> {
  const hit = cache.get(user.id);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.data.filter((f) => f.albumCount >= minAlbums);

  const albums = await allAlbums(user);
  const tagsOf = (al: AlbumRow) => (al.GenreItems?.map((g) => g.Name) ?? al.Genres ?? []).filter(Boolean);
  // Each artist's one family from all their albums' tags (or online genres when none say anything);
  // their albums follow it unless an album's own tags and MusicBrainz agree on another (genreBook.ts).
  const artists = new Map<string, BookArtist>();
  for (const al of albums) {
    const a = al.AlbumArtists?.[0];
    if (!a?.Id || various(a.Name)) continue;
    const cur = artists.get(norm(a.Id)) ?? { name: a.Name, tagLists: [] };
    const tags = tagsOf(al);
    if (tags.length) cur.tagLists.push(tags);
    cur.mbid ??= albumArtistMbid(al);
    artists.set(norm(a.Id), cur);
  }
  const bookAlbum = (al: AlbumRow): BookAlbum => {
    const a = al.AlbumArtists?.[0];
    return { artist: various(a?.Name) ? undefined : a?.Name, name: al.Name, tags: tagsOf(al), releaseGroup: releaseGroupOf(al.ProviderIds) };
  };
  const artistOf = (al: AlbumRow) => {
    const a = al.AlbumArtists?.[0];
    return a?.Id && !various(a.Name) ? artists.get(norm(a.Id)) : undefined;
  };
  // Slower lookups finish in the background; then the next visit rebuilds with them.
  await lookUpGenres(
    {
      artists: [...artists.values()],
      albums: albums.map((al) => ({ album: bookAlbum(al), artistFam: artistOf(al) && artistFamilyNow(artistOf(al)!) })),
    },
    { onLate: () => cache.delete(user.id) },
  );
  const artistFam = new Map<string, GenreFamily>();
  for (const [id, a] of artists) artistFam.set(id, artistFamilyNow(a));

  const fams = new Map<string, { fam: GenreFamily; ids: Map<string, string>; albums: AlbumRow[]; artists: Map<string, { Id: string; Name: string; n: number }> }>();
  for (const al of albums) {
    const a = al.AlbumArtists?.[0];
    const fromArtist = a?.Id && !various(a.Name) ? artistFam.get(norm(a.Id)) : undefined;
    const fam = albumFamilyNow(bookAlbum(al), fromArtist);
    const cur = fams.get(fam.key) ?? { fam, ids: new Map<string, string>(), albums: [] as AlbumRow[], artists: new Map<string, { Id: string; Name: string; n: number }>() };
    // Only the album's tags that are in this family: genre radio fetches songs by these ids too (for
    // disc-folder songs) and keeps only this family's albums, so a corrected album's off-family tags
    // ("Electronic" on Turnstile) would only fetch songs it then drops.
    for (const g of al.GenreItems ?? []) if (familyOf(g.Name).key === fam.key) cur.ids.set(norm(g.Id), g.Id);
    cur.albums.push(al);
    for (const x of al.AlbumArtists ?? []) {
      if (!x?.Id || various(x.Name)) continue;
      const e = cur.artists.get(norm(x.Id)) ?? { Id: x.Id, Name: x.Name, n: 0 };
      e.n++;
      cur.artists.set(norm(x.Id), e);
    }
    fams.set(fam.key, cur);
  }
  const data: GenreFamilyResult[] = [...fams.values()]
    .map((f) => ({
      key: f.fam.key,
      name: f.fam.name,
      genreIds: [...f.ids.values()],
      albumCount: f.albums.length,
      artistCount: f.artists.size,
      collage: f.albums
        .filter((a) => a.ImageTags?.Primary)
        .slice(0, 4)
        .map((a) => ({ id: a.Id, imageTag: a.ImageTags!.Primary })),
      albums: f.albums
        .map(({ Genres, GenreItems, ...rest }) => ({ ...rest, Type: 'MusicAlbum' }))
        .sort((a, b) => a.Name.localeCompare(b.Name)),
      artists: [...f.artists.values()].sort((a, b) => b.n - a.n || a.Name.localeCompare(b.Name)).map((a) => ({ Id: a.Id, Name: a.Name, Type: 'MusicArtist' as const })),
    }))
    .sort((a, b) => Number(a.key === 'other') - Number(b.key === 'other') || b.albumCount - a.albumCount || a.name.localeCompare(b.name));
  cache.set(user.id, { at: Date.now(), data });
  return data.filter((f) => f.albumCount >= minAlbums);
}
