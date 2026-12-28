// Your music taste (per person, private) and the DJ card's settings. Every route needs the person's
// own Jellyfin token; the person is always the one the token belongs to (req.user), never a parameter.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { DJ, DJ_MODES, DJ_MOODS } from '../djPlan.js';
import { choosableFamily, familyByKey } from '../genres.js';
import type { TwuanflixUser } from '../jellyfin.js';
import { foldText } from '../jellyfin.js';
import { jellyfin, listeningProfile, plays, primaryArtist, type ListeningProfile, type MixTrack } from '../mixes.js';
import { artistKey, isAliasName, isSingleName, nameKey } from '../names.js';
import { clearChoices, markSeen, putChoice, setDjSettings, tasteSettings } from '../taste.js';
import { artistMbidOf, CHOICE_VALUES, normId, OTHER_FAMILY, recordingOf, tagKeyOf, type ChoiceRow, type ChoiceValue } from '../tasteRules.js';

type Choice = (typeof CHOICE_VALUES)[number];
const choiceOf = (v?: ChoiceValue): Choice => v ?? 'normal';
/** An artist's or a section's family, or null for Other (never shown as a family). */
const familyRef = (key?: string) => (key && key !== OTHER_FAMILY ? { key, name: familyByKey(key)?.name ?? key } : null);

const Value = z.enum(CHOICE_VALUES);
const Id = z.string().regex(/^[0-9a-f-]{32,36}$/i);
const PutBody = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('family'), key: z.string().max(40), value: Value }),
  z.object({ kind: z.literal('artist'), id: Id.optional(), name: z.string().min(1).max(300).optional(), value: Value }),
  z.object({ kind: z.literal('song'), id: Id, value: Value }),
]);
const SettingsBody = z.object({ mode: z.enum(DJ_MODES as [string, ...string[]]).optional(), mood: z.enum(DJ_MOODS as [string, ...string[]]).optional() });

interface ItemDto extends Omit<MixTrack, 'Type'> {
  Type: string;
  ProviderIds?: Record<string, string>;
}

/** One item as the person sees it (their library and permissions), with ProviderIds. */
async function itemById(user: TwuanflixUser, id: string): Promise<ItemDto | undefined> {
  const r = await jellyfin(user)<{ Items?: ItemDto[] }>('/Items', { Ids: id, Fields: 'Genres,ProviderIds', EnableUserData: 'false' });
  return r.Items?.find((i) => normId(i.Id) === normId(id));
}

const choiceApi = (r: ChoiceRow | null) =>
  r && {
    kind: r.kind,
    key: r.key,
    value: r.value,
    name: r.name,
    ...(r.artist_name ? { artistName: r.artist_name } : {}),
    ...(r.jellyfin_id ? { id: r.jellyfin_id } : {}),
    ...(r.mbid ? { mbid: r.mbid } : {}),
    changedAt: r.changed_at,
  };

export async function tasteRoutes(app: FastifyInstance) {
  // The whole page: summary, genres, top artists, left out, and whether the person has seen it.
  app.get('/api/taste', async (req) => {
    const user = req.user!;
    const p = await listeningProfile(user, { playedLimit: 5000, favoritesLimit: 5000 });
    const { taste, familyOfArtist, libraryArtists, hiddenChoices } = p;
    const { total, played, unplayed } = familyOrder(p);
    // Other isn't shown (it isn't choosable); its plays still count in the total, so shares stay "of your plays".
    const genres = played.map(({ key, plays: n }) => ({
      ...familyRef(key)!,
      plays: n,
      share: Math.round((n / Math.max(total, 1)) * 1000) / 1000,
      choice: choiceOf(taste.familyChoice(key)),
    }));
    const otherGenres = unplayed.map(({ key, artistCount }) => ({ ...familyRef(key)!, artistCount, choice: choiceOf(taste.familyChoice(key)) }));

    // Top 25 (rawTop): only real library artists; combined credits count as their main artist.
    const artists = p.rawTop.map((a) => {
      const key = artistKey(a.name);
      const lib = libraryArtists.get(key);
      return {
        id: a.id,
        name: a.name,
        nameKey: key,
        ...(lib?.imageTag ? { imageTag: lib.imageTag, imageId: lib.Id } : {}),
        ...(lib?.mbid ? { mbid: lib.mbid } : {}),
        family: familyRef(familyOfArtist(key)),
        choice: choiceOf(taste.artistChoice(key)),
      };
    });

    // Left out: every Dislike still in the library (others stay stored, hidden, until they come back).
    const dislikes = taste.rows.filter((r) => r.value === 'dislike' && !hiddenChoices.has(r.id) && !(r.kind === 'family' && r.key === OTHER_FAMILY));
    const songsFound = await findSongs(user, dislikes.filter((r) => r.kind === 'song'), taste.dislikedSong);
    const leftOut = dislikes
      .filter((r) => r.kind !== 'song' || songsFound.has(r.id))
      .map((r) => ({
        kind: r.kind,
        key: r.key,
        name: r.kind === 'family' ? (familyByKey(r.key)?.name ?? r.name) : r.name,
        ...(r.artist_name ? { artistName: r.artist_name } : {}),
        ...(r.jellyfin_id ? { id: r.jellyfin_id } : {}),
        changedAt: r.changed_at,
      }));

    const mainFamilies = genres.slice(0, 3).map((g) => g.name);
    return {
      summary: { plays: total, favorites: p.favorites.length, mainFamilies, hasPlays: total > 0 || p.favorites.length > 0 },
      genres,
      otherGenres,
      artists,
      leftOut,
      seen: tasteSettings(user.id).seen,
    };
  });

  // Every artist in the library with its choice, in sections by genre family: the families in the
  // taste page's order (Your genres by share of plays, then Others in your library), each A–Z, and
  // artists with no family last (key "other"; the app names that section). Each artist once, in their
  // main family. ?q= searches names across all of them (sections with no match are left out).
  // Only real artists: combined credits ("2Pac / Above The Law") count as the artists inside them.
  app.get<{ Querystring: { q?: string } }>('/api/taste/artists', async (req) => {
    const user = req.user!;
    const q = foldText(String(req.query.q ?? '').slice(0, 200));
    const p = await listeningProfile(user, { playedLimit: 5000 });
    const { libraryArtists, taste, familyOfArtist } = p;
    const { played, unplayed } = familyOrder(p);
    const order = [...played, ...unplayed].map((f) => f.key);
    const byFamily = new Map<string, ReturnType<typeof artistDto>[]>();
    for (const [key, a] of libraryArtists) {
      if (q && !foldText(a.Name).includes(q)) continue;
      const fam = familyOfArtist(key) ?? OTHER_FAMILY;
      const list = byFamily.get(fam) ?? [];
      list.push(artistDto(key, a, fam, taste.artistChoice(key)));
      byFamily.set(fam, list);
    }
    const keys = [...order.filter((k) => byFamily.has(k)), ...[...byFamily.keys()].filter((k) => k !== OTHER_FAMILY && !order.includes(k)).sort()];
    if (byFamily.has(OTHER_FAMILY)) keys.push(OTHER_FAMILY);
    const sections = keys.map((key) => ({
      key,
      // "More artists" for Other; the app owns the label.
      name: key === OTHER_FAMILY ? 'More artists' : (familyByKey(key)?.name ?? key),
      artists: byFamily.get(key)!.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })),
    }));
    return { total: sections.reduce((n, s) => n + s.artists.length, 0), sections };
  });

  // Set one choice. value "normal" removes it. Clears the person's cached mixes at once.
  app.put('/api/taste', async (req, reply) => {
    const user = req.user!;
    const body = PutBody.parse(req.body);
    let row: ChoiceRow | null;
    if (body.kind === 'family') {
      const fam = choosableFamily(body.key);
      if (!fam) return reply.code(400).send({ error: 'Unknown genre family' });
      row = putChoice(user.id, { kind: 'family', key: fam.key, value: body.value, name: fam.name });
    } else if (body.kind === 'artist') {
      if (!body.id && !body.name) return reply.code(400).send({ error: 'Give the artist id or name' });
      const item = body.id ? await itemById(user, body.id) : undefined;
      const name = item?.Name ?? body.name;
      if (!name || (item && item.Type !== 'MusicArtist')) return reply.code(404).send({ error: 'Artist not found' });
      // A combined credit ("2Pac / Above The Law", from Library's artist page) is saved as its main
      // known artist (first known part that isn't a guest), the artist the rules match songs by. A
      // name that resolves to nobody known is saved as it is (it still matches songs credited to it).
      const main = isSingleName(name) && !isAliasName(name) ? undefined : await mainArtistFor(user, name);
      row = putChoice(user.id, main
        ? { kind: 'artist', key: main.key, value: body.value, name: main.Name, mbid: main.mbid, jellyfinId: normId(main.Id) }
        : {
            kind: 'artist',
            key: artistKey(name),
            value: body.value,
            name,
            mbid: item ? artistMbidOf(item) : undefined,
            jellyfinId: item ? normId(item.Id) : undefined,
          });
    } else {
      const item = await itemById(user, body.id);
      if (!item || item.Type !== 'Audio') return reply.code(404).send({ error: 'Song not found' });
      row = putChoice(user.id, {
        kind: 'song',
        key: normId(item.Id),
        value: body.value,
        name: item.Name,
        artistName: primaryArtist(item as MixTrack)?.Name ?? item.Artists?.[0] ?? item.AlbumArtist,
        jellyfinId: normId(item.Id),
        recording: recordingOf(item),
        tagKey: tagKeyOf(item),
      });
    }
    return { choice: choiceApi(row), value: body.value, mixesChanged: true };
  });

  // Start over: every choice back to Normal.
  app.delete('/api/taste', async (req) => {
    clearChoices(req.user!.id);
    return { cleared: true, mixesChanged: true };
  });

  // The person has seen the page (the first DJ tap shows it once, across all their devices).
  app.post('/api/taste/seen', async (req) => {
    markSeen(req.user!.id);
    return { seen: true };
  });

  // What Shuffle all and the app's own radio leave out (they pick songs in the app): every library
  // artist that's left out (their own Dislike, or their family's unless they have their own choice) and
  // every disliked song; and under `less`, the same for Less, whose songs the app keeps with the chance
  // `lessKeep` (about half as often). Match a song by its main artist (first of Artists) id or name, and
  // by song id. Combined artist entries ("2Pac / Above The Law") are listed with their main artist.
  app.get('/api/taste/filter', async (req) => {
    const user = req.user!;
    const p = await listeningProfile(user);
    const { taste, familyOfArtist, libraryArtists, hiddenChoices, combined } = p;
    const empty = { artistIds: [] as string[], artistNames: [] as string[], songIds: [] as string[], families: [] as string[] };
    if (taste.isEmpty) return { ...empty, less: empty, lessKeep: DJ.lessWeight };
    const listFor = (value: 'dislike' | 'less') => {
      const inList = (key: string) => {
        const w = taste.weightOf(key, familyOfArtist(key));
        return value === 'dislike' ? w === 0 : w > 0 && w < 1;
      };
      const out: { Id: string; Name: string }[] = [...libraryArtists.entries()].filter(([key]) => inList(key)).map(([, a]) => a);
      out.push(...combined.filter((c) => inList(c.main)));
      return {
        artistIds: out.map((a) => normId(a.Id)),
        artistNames: out.map((a) => a.Name),
        songIds: taste.rows.filter((r) => r.kind === 'song' && r.value === value && !hiddenChoices.has(r.id)).map((r) => r.key),
        families: [...taste.families.entries()].filter(([k, v]) => v === value && k !== OTHER_FAMILY).map(([k]) => k),
      };
    };
    return { ...listFor('dislike'), less: listFor('less'), lessKeep: DJ.lessWeight };
  });

  // The DJ card: Familiar / Mixed / Discover and Any / Chill / Upbeat. They apply from the next set.
  app.get('/api/dj/settings', async (req) => {
    const s = tasteSettings(req.user!.id);
    return { mode: s.mode, mood: s.mood, modes: DJ_MODES, moods: DJ_MOODS };
  });
  app.put('/api/dj/settings', async (req) => {
    const body = SettingsBody.parse(req.body);
    const s = setDjSettings(req.user!.id, body as { mode?: (typeof DJ_MODES)[number]; mood?: (typeof DJ_MOODS)[number] });
    return { mode: s.mode, mood: s.mood, modes: DJ_MODES, moods: DJ_MOODS };
  });
}

/**
 * The library artist a combined name or an owner's alias stands for (its main known or canonical
 * artist), or undefined when the name is itself that library artist or names nobody known. Reads the library as listeningProfile() does.
 */
async function mainArtistFor(user: TwuanflixUser, name: string) {
  const p = await listeningProfile(user, { playedLimit: 1, favoritesLimit: 1 });
  // The artist itself (an alias, "'N Sync", keys as its canonical artist), else the main known artist.
  const key = p.libraryArtists.has(artistKey(name)) ? artistKey(name) : p.resolver.mainKeyOf(name);
  const lib = key ? p.libraryArtists.get(key) : undefined;
  return key && lib && nameKey(lib.Name) !== nameKey(name) ? { key, ...lib } : undefined;
}

/**
 * Which disliked songs are still in the library: by id, else found again by recording id or tag key
 * (searching by title), saving the new id. Up to 25 searches per call; the rest show next time.
 */
async function findSongs(user: TwuanflixUser, rows: ChoiceRow[], match: (t: ItemDto, rekey: boolean) => ChoiceRow | undefined): Promise<Set<number>> {
  const found = new Set<number>();
  if (!rows.length) return found;
  const get = jellyfin(user);
  const byId = new Map(rows.map((r) => [r.key, r]));
  for (let i = 0; i < rows.length; i += 100) {
    const ids = rows.slice(i, i + 100).map((r) => r.key);
    const res = await get<{ Items?: ItemDto[] }>('/Items', { Ids: ids.join(','), Fields: 'ProviderIds', EnableUserData: 'false' }).catch(() => ({ Items: [] as ItemDto[] }));
    for (const it of res.Items ?? []) {
      const r = byId.get(normId(it.Id));
      if (r && it.Type === 'Audio') found.add(r.id);
    }
  }
  for (const r of rows.filter((x) => !found.has(x.id)).slice(0, 25)) {
    const res = await get<{ Items?: ItemDto[] }>('/Items', {
      searchTerm: r.name,
      IncludeItemTypes: 'Audio',
      Recursive: 'true',
      Fields: 'ProviderIds',
      EnableUserData: 'false',
      Limit: '50',
    }).catch(() => ({ Items: [] as ItemDto[] }));
    if ((res.Items ?? []).some((it) => it.Type === 'Audio' && match(it, true) === r)) found.add(r.id);
  }
  return found;
}


type LibraryArtistOf = ListeningProfile['libraryArtists'] extends Map<string, infer A> ? A : never;

/** One artist row (taste page and All artists). */
function artistDto(key: string, a: LibraryArtistOf, family: string | undefined, choice: ChoiceValue | undefined) {
  return {
    id: a.Id,
    name: a.Name,
    nameKey: key,
    ...(a.imageTag ? { imageTag: a.imageTag } : {}),
    ...(a.mbid ? { mbid: a.mbid } : {}),
    family: familyRef(family),
    choice: choiceOf(choice),
  };
}

/**
 * The person's genre families in the taste page's order, Other left out: `played` = Your genres (by
 * share of plays, biggest first; a song counts as its main artist's family), `unplayed` = Others in
 * your library (families they own, or have a choice on, but never play; most artists first).
 * `total` counts every play, Other's included.
 */
function familyOrder(p: ListeningProfile) {
  const { taste, familyOfArtist, libraryArtists, resolver } = p;
  const familyPlays = new Map<string, number>();
  let total = 0;
  for (const t of p.played) {
    const n = plays(t);
    const key = artistKey(primaryArtist(t, resolver)?.Name ?? t.Artists?.[0] ?? '');
    const fam = familyOfArtist(key, t) ?? OTHER_FAMILY;
    familyPlays.set(fam, (familyPlays.get(fam) ?? 0) + n);
    total += n;
  }
  const played = [...familyPlays.entries()]
    .filter(([key, n]) => n > 0 && key !== OTHER_FAMILY)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([key, n]) => ({ key, plays: n }));
  const owned = new Map<string, number>();
  for (const a of libraryArtists.values()) for (const f of a.families) owned.set(f, (owned.get(f) ?? 0) + 1);
  for (const f of taste.families.keys()) if (!owned.has(f)) owned.set(f, 0);
  const unplayed = [...owned.entries()]
    .filter(([key]) => !familyPlays.get(key) && key !== OTHER_FAMILY && familyByKey(key))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([key, artistCount]) => ({ key, artistCount }));
  return { total, played, unplayed };
}
