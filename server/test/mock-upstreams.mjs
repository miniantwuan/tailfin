// Fake Jellyfin + Jellyseerr + Lidarr on one port, for API tests.
// Each SME keeps the fixtures for their system accurate to the real API.
// Every request is recorded in `calls` so tests can check what we sent upstream.
import { existsSync, readdirSync } from 'node:fs';
import http from 'node:http';

// Mocks for private parts (test/private/mock-*.mjs), loaded only when that folder is there.
const privateDir = new URL('./private/', import.meta.url);
const privateMocks = [];
if (existsSync(privateDir)) {
  for (const name of readdirSync(privateDir).filter((n) => /^mock-.*\.mjs$/.test(n)).sort()) privateMocks.push(await import(new URL(name, privateDir).href));
}

export function startMockUpstreams() {
  const calls = [];
  const state = {};

  const users = {
    admintok: { Id: 'aaaa-1111', Name: 'Admin', Policy: { IsAdministrator: true } },
    kidtok: { Id: 'bbbb2222', Name: 'Kid', Policy: { IsAdministrator: false } },
  };
  const RADIOHEAD = 'a74b1b7f-71a5-4011-9441-d0b5e4122711';
  const OK_COMPUTER = '0b6b4ba0-d36f-47bd-b4ea-6a5b91842d29';
  const lidarr = lidarrSim(state, { RADIOHEAD, OK_COMPUTER });

  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    calls.push({ method: req.method, path: p, query: Object.fromEntries(u.searchParams), headers: req.headers, body: body ? JSON.parse(body) : undefined });
    const send = (o, s = 200) => {
      res.writeHead(s, { 'content-type': 'application/json' });
      res.end(JSON.stringify(o));
    };

    // ---- Jellyfin ----
    // Library fixture. Shapes follow BaseItemDto: 32-hex ids without dashes, AlbumArtists/ArtistItems as {Name, Id}.
    function jellyfinLibrary() {
      let n = 0;
      const hid = () => (++n).toString(16).padStart(32, '0');
      const artist = (Name) => ({ Id: hid(), Name, Type: 'MusicArtist', ImageTags: { Primary: 'a1b2' }, BackdropImageTags: [] });
      const killers = artist('The Killers');
      const maiden = artist('Iron Maiden');
      const radiohead = artist('Radiohead');
      const yyy = artist('Yeah Yeah Yeahs');
      const trio = artist('Sunny Day Trio');
      const beyonce = artist('Beyoncé');
      const ref = (a) => ({ Name: a.Name, Id: a.Id });
      const album = (Name, a, ProductionYear) => ({
        Id: hid(), Name, Type: 'MusicAlbum', ProductionYear, AlbumArtist: a.Name, AlbumArtists: [ref(a)],
        Artists: [a.Name], ArtistItems: [ref(a)], ImageTags: { Primary: 'c3d4' }, IsFolder: true,
      });
      const song = (Name, al, a) => ({
        Id: hid(), Name, Type: 'Audio', Album: al.Name, AlbumId: al.Id, AlbumPrimaryImageTag: 'c3d4',
        AlbumArtist: al.AlbumArtist, AlbumArtists: al.AlbumArtists, Artists: [a.Name], ArtistItems: [ref(a)],
        ProductionYear: al.ProductionYear, RunTimeTicks: 2220000000, MediaType: 'Audio', ImageTags: {}, IsFolder: false,
      });
      const hotFuss = album('Hot Fuss', killers, 2004);
      const killersLp = album('Killers', maiden, 1981);
      const okc = album('OK Computer', radiohead, 1997);
      const blitz = album("It's Blitz!", yyy, 2009);
      const sunny = album('Sunny Sessions', trio, 2019);
      const iAmSasha = album('I Am... Sasha Fierce', beyonce, 2008);
      const items = [
        hotFuss, killersLp, okc, blitz, sunny, iAmSasha,
        song('Mr. Brightside', hotFuss, killers),
        song('Somebody Told Me', hotFuss, killers),
        song('Brightside Blues', sunny, trio),
        song('Killers', killersLp, maiden),
        // Lots of song matches for "killers", to check they can't crowd out artists and albums.
        ...Array.from({ length: 40 }, (_, i) => song(`Killers (Live ${String(i + 1).padStart(2, '0')})`, killersLp, maiden)),
        song('Paranoid Android', okc, radiohead),
        song('Zero', blitz, yyy),
        song('Halo', iAmSasha, beyonce),
        { Id: hid(), Name: 'Road trip', Type: 'Playlist', MediaType: 'Audio', ChildCount: 42, ImageTags: {} },
        { Id: hid(), Name: 'Killers of the Flower Moon', Type: 'Movie', ProductionYear: 2023, ImageTags: { Primary: 'e5f6' } },
      ];
      return { artists: [killers, maiden, radiohead, yyy, trio, beyonce], items };
    }

    // Sign-in with a password (server-side admin pages). Shape: Jellyfin.Api AuthenticationResult
    // { User: UserDto, SessionInfo, AccessToken, ServerId }; a wrong name or password is a 401.
    if (p === '/Users/AuthenticateByName' && req.method === 'POST') {
      const creds = { admin: ['adminpw', 'admintok'], kid: ['kidpw', 'kidtok'], locked: ['lockedpw', null] };
      const b = body ? JSON.parse(body) : {};
      const hit = creds[String(b.Username ?? '').toLowerCase()];
      if (state.jellyfinDown) return send({ message: 'down' }, 503);
      // Jellyfin throws ArgumentException (400) when the client header has no DeviceId.
      if (!/DeviceId="[^"]+"/.test(req.headers.authorization ?? '')) return send('Error processing request.', 400);
      if (!hit || hit[0] !== b.Pw) return send('Error processing request.', 401);
      // A right password Jellyfin still refuses (disabled, no remote access…): SecurityException → 403.
      if (!hit[1]) return send('User account has been disabled.', 403);
      return send({ User: users[hit[1]], SessionInfo: { Id: 'sess1', UserId: users[hit[1]].Id }, AccessToken: hit[1], ServerId: 'srv1' });
    }
    // POST /Library/Media/Updated (LibraryController.PostUpdatedMedia), as in mock-jellyfin-admin.mjs: only
    // `Authorization: MediaBrowser Token="<admin key>"` (state.jellyfinAdminKey, default "jf-admin-key"), else
    // 401 with an empty body; 400 ProblemDetails without a body, 400 when an update has no Path; else 204.
    if (p === '/Library/Media/Updated' && req.method === 'POST') {
      const auth = req.headers.authorization ?? '';
      const token = /^MediaBrowser\s/i.test(auth) ? auth.match(/Token="([^"]*)"/)?.[1] : undefined;
      if (!token || token !== (state.jellyfinAdminKey ?? 'jf-admin-key')) {
        res.writeHead(401);
        return res.end();
      }
      const b = body ? JSON.parse(body) : undefined;
      if (!b) return send({ type: 'https://tools.ietf.org/html/rfc9110#section-15.5.1', title: 'One or more validation errors occurred.', status: 400, errors: { dto: ['The dto field is required.'] } }, 400);
      if ((b.Updates ?? []).some((x) => x.Path == null)) {
        res.writeHead(400, { 'content-type': 'text/plain' });
        return res.end('Error processing request.');
      }
      res.writeHead(204);
      return res.end();
    }
    if (p === '/Sessions/Logout' && req.method === 'POST') {
      if (!/Token="[^"]+"/.test(req.headers.authorization ?? '')) return send({}, 401);
      res.writeHead(204);
      return res.end();
    }
    if (p === '/Users/Me') {
      const t = req.headers.authorization?.match(/Token="(.*)"/)?.[1];
      return users[t] ? send(users[t]) : send({}, 401);
    }
    // Library search. Mirrors Jellyfin 10.10/10.11 (BaseItemRepository.TranslateQuery):
    // searchTerm is a case- and accent-insensitive "contains" on the item's own Name only
    // (no artist names, no punctuation folding). /Items doesn't return MusicArtist items that
    // live outside the user's library folders (the usual case), so artists come from /Artists.
    // /Artists/AlbumArtists (10.9+): only artists some item lists as an album artist.
    if (p === '/Artists/AlbumArtists') {
      const t = req.headers.authorization?.match(/Token="(.*)"/)?.[1];
      if (!users[t]) return send({}, 401);
      const lib = jellyfinLibrary();
      const album = new Set(lib.items.flatMap((i) => (i.AlbumArtists ?? []).map((r) => r.Id)));
      const items = lib.artists.filter((a) => album.has(a.Id)).sort((a, b) => a.Name.localeCompare(b.Name));
      return send({ Items: items, TotalRecordCount: items.length, StartIndex: 0 });
    }
    if (p === '/Items' || p === '/Artists' || /^\/Users\/\w+\/Items$/.test(p)) {
      const t = req.headers.authorization?.match(/Token="(.*)"/)?.[1];
      if (!users[t]) return send({}, 401);
      const lib = jellyfinLibrary();
      const q = u.searchParams;
      const clean = (v) => v.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
      const term = q.get('searchTerm') ? clean(q.get('searchTerm')) : undefined;
      const types = q.get('IncludeItemTypes')?.split(',');
      let items = p === '/Artists' ? lib.artists : lib.items.filter((i) => !types || types.includes(i.Type));
      if (term) items = items.filter((i) => clean(i.Name).includes(term));
      items = [...items].sort((a, b) => a.Name.localeCompare(b.Name));
      const limit = Number(q.get('Limit') ?? q.get('limit') ?? items.length);
      return send({ Items: items.slice(0, limit), TotalRecordCount: items.length, StartIndex: 0 });
    }

    // ---- Jellyseerr ----
    // Shapes follow Seerr v3.5 (seerr-team/seerr): mediaInfo is the Media entity, whose
    // downloadStatus[] is DownloadingItem[] (server/lib/downloadtracker.ts) copied from the
    // Sonarr/Radarr queue. TV queue items carry `episode` (Sonarr includeEpisode=true).
    if (p === '/api/v1/search') {
      if (u.searchParams.get('query') === 'status check') {
        return send({ page: 1, totalPages: 1, totalResults: SEERR_STATUS_TITLES.length, results: SEERR_STATUS_TITLES.map(seerrSearchResult) });
      }
      return send({
        results: [
          { id: 603, mediaType: 'movie', title: 'The Matrix', releaseDate: '1999-03-31', posterPath: '/m.jpg', mediaInfo: { id: 1, tmdbId: 603, mediaType: 'movie', status: 5, status4k: 1, ratingKey: null, ratingKey4k: null, jellyfinMediaId: 'f1e2d3c4b5a697881f2e3d4c5b6a7980', jellyfinMediaId4k: null, mediaUrl: 'http://jellyfin.local/web/index.html#!/details?id=f1e2d3c4b5a697881f2e3d4c5b6a7980&context=home&serverId=abc' } },
          { id: 1, mediaType: 'person', name: 'Someone' },
        ],
      });
    }
    // Users, import, per-user settings and quotas: a small simulator (seerrUsersSim, bottom of this file).
    {
      const handled = seerrUsersSim(state).handle(req.method, p, body ? JSON.parse(body) : undefined, send);
      if (handled !== false) return;
    }
    if (p === '/api/v1/request' && req.method === 'POST') return send({ id: 99, status: 1 }, 201);
    if (p === '/api/v1/request') {
      const extra = SEERR_STATUS_TITLES.map((t, i) => ({
        id: 200 + i,
        type: t.mediaType,
        status: t.mediaInfo?.status === 2 ? 1 : 2,
        is4k: false,
        requestedBy: { id: 7 },
        media: { ...withoutRequests(t.mediaInfo), tmdbId: t.id, mediaType: t.mediaType },
        createdAt: '2026-02-01T00:00:00.000Z',
      }));
      return send({
        pageInfo: { pages: 1, pageSize: 30, results: 1 + extra.length, page: 1 },
        results: [{ id: 99, type: 'movie', status: 1, requestedBy: { id: 7 }, media: { tmdbId: 603, status: 2 }, createdAt: '2026-01-01' }, ...extra],
      });
    }
    if (p === '/api/v1/movie/603') return send({ id: 603, title: 'The Matrix', releaseDate: '1999-03-31' });
    {
      const m = p.match(/^\/api\/v1\/(movie|tv)\/(\d+)$/);
      const t = m && SEERR_STATUS_TITLES.find((x) => x.mediaType === m[1] && x.id === Number(m[2]));
      if (t) {
        const { mediaType, ...details } = t;
        return send(details);
      }
    }

    // ---- Lidarr ----
    // Shapes follow Lidarr's v1 ArtistResource / AlbumResource (Lidarr/Lidarr develop, src/Lidarr.Api.V1).
    // Note: ArtistResource has no album list, so /artist/lookup never includes albums.
    // Writes go to a small simulator (lidarrSim, bottom of this file) that copies what Lidarr does
    // after an add: refresh, disk scan, then apply addOptions and search.
    // Untracked lookup results: `url` is a relative /MediaCoverProxy path (ConvertToLocalUrls, id 0).
    let radioheadLookup = { artistName: 'Radiohead', foreignArtistId: RADIOHEAD, overview: 'English rock band.', remotePoster: 'http://img/r.jpg', images: [{ coverType: 'poster', url: '/MediaCoverProxy/9f8e7d/r.jpg', remoteUrl: 'http://img/r.jpg' }] };
    // Once tracked, the lookup returns Lidarr's own copy (SkyHookProxy.SearchForNewArtist → FindById),
    // with local /MediaCover urls and no remotePoster.
    const trackedRadiohead = state.lidarr?.artists.find((a) => a.foreignArtistId === RADIOHEAD);
    if (trackedRadiohead) radioheadLookup = { ...trackedRadiohead, images: (trackedRadiohead.images ?? []).map((i) => ({ ...i, url: `/MediaCover/${trackedRadiohead.id}/${i.coverType}.jpg` })) };
    if (p === '/api/v1/artist/lookup') {
      if (state.lidarrLookupDown) return send({ message: 'Search for \'x\' failed. Unable to communicate with LidarrAPI.' }, 500);
      const term = u.searchParams.get('term') ?? '';
      // Lidarr returns [] for an unknown "lidarr:<mbid>" (SkyHookProxy.SearchForNewArtist).
      if (term.startsWith('lidarr:')) return send(term === `lidarr:${RADIOHEAD}` ? [radioheadLookup] : []);
      // Smaller artists Lidarr's artist lookup misses (its album lookup still finds their releases).
      if (/showing teeth|tiny obscure band/i.test(term)) return send([]);
      return send([radioheadLookup]);
    }
    // Optional private mocks (test/private, left out of the public release).
    for (const m of privateMocks) if ((await m.handle(state, req, p, u, body ? JSON.parse(body) : undefined, send)) !== false) return;
    if (p.startsWith('/api/v1/')) {
      const handled = lidarr.handle(req.method, p.slice('/api/v1'.length), u.searchParams, body ? JSON.parse(body) : undefined, send);
      if (handled !== false) return;
    }

    // MusicBrainz web service (lidarr.ts uses it only for albums of artists not yet in Lidarr).
    // Shape from musicbrainz-server lib/MusicBrainz/Server/WebService/Serializer/JSON/2/ReleaseGroup.pm.
    // Artist search. Shape: musicbrainz.org/doc/MusicBrainz_API/Search ({ artists: [{ id, name, score, ... }] }).
    // One artist (GET /ws/2/artist/<mbid>).
    if (p === '/ws/2/artist/44444444-4444-4444-8444-000000000001') {
      return send({ id: '44444444-4444-4444-8444-000000000001', name: 'Tiny Obscure Band', disambiguation: 'Ohio punk band', type: 'Group' });
    }
    if (p === '/ws/2/artist') {
      const query = u.searchParams.get('query') ?? '';
      if (/tiny obscure band/i.test(query)) {
        return send({ created: '2026-01-01T00:00:00Z', count: 2, offset: 0, artists: [
          { id: '44444444-4444-4444-8444-000000000001', name: 'Tiny Obscure Band', score: 100, disambiguation: 'Ohio punk band' },
          { id: '44444444-4444-4444-8444-000000000002', name: 'Tiny Obscure Bandits', score: 62 },
        ] });
      }
      return send({ created: '2026-01-01T00:00:00Z', count: 0, offset: 0, artists: [] });
    }
    if (p === '/ws/2/release-group') {
      if (state.musicBrainzDown) return send({ error: 'Your requests are exceeding the allowable rate limit.' }, 503);
      if (u.searchParams.get('artist') === '44444444-4444-4444-8444-000000000001') {
        return send({ 'release-group-count': 1, 'release-group-offset': 0, 'release-groups': [
          { id: '44444444-4444-4444-8444-000000000010', title: 'Basement Demos', 'primary-type': 'EP', 'primary-type-id': 'x', 'secondary-types': [], 'secondary-type-ids': [], 'first-release-date': '2022-06-01', disambiguation: '' },
        ] });
      }
      if (u.searchParams.get('artist') !== RADIOHEAD) return send({ error: 'Not Found' }, 404);
      const rg = (id, title, type, date, secondary = []) => ({ id, title, 'primary-type': type, 'primary-type-id': 'x', 'secondary-types': secondary, 'secondary-type-ids': [], 'first-release-date': date, disambiguation: '' });
      const groups = [
        rg(OK_COMPUTER, 'OK Computer', 'Album', '1997-05-21'),
        rg('33333333-3333-4333-8333-000000000001', 'A Moon Shaped Pool', 'Album', '2016-05-08'),
        rg('33333333-3333-4333-8333-000000000002', 'I Might Be Wrong', 'Album', '2001-11-12', ['Live']),
        rg('33333333-3333-4333-8333-000000000003', 'Creep', 'Single', '1992-09-21'),
        rg('33333333-3333-4333-8333-000000000004', 'Untitled demo', null, ''),
      ];
      return send({ 'release-group-count': groups.length, 'release-group-offset': 0, 'release-groups': groups });
    }

    send({ message: `not mocked: ${req.method} ${p}` }, 404);
  });

  return new Promise((resolve) => {
    server.listen(0, () => resolve({ port: server.address().port, calls, state, close: () => server.close(), ids: { RADIOHEAD, OK_COMPUTER } }));
  });
}

// ---- Lidarr simulator ----
// Models what Lidarr (develop, src/NzbDrone.Core/Music) does with writes, so tests can check the end
// state rather than just the request body:
// - POST /album: AddAlbumService adds a new artist without a refresh (AddArtistService sets the artist
//   unmonitored when addOptions.monitor is "none"), inserts the album as sent, then refreshes the
//   artist (new albums get monitored per monitorNewItems) and rescans its folder.
// - After the scan, ArtistScannedHandler: if the artist still has addOptions, SetAlbumMonitoredStatus
//   applies them to ALL the artist's albums (albumsToMonitor wins over monitor), queues
//   MissingAlbumSearch if searchForMissingAlbums, and clears addOptions. Otherwise it searches albums
//   flagged addOptions.searchForNewAlbum (AlbumRefreshedService.Search).
// - Searches "download" instantly (all track files present) unless state.lidarrNoDownloads is set.
//   With state.lidarrQueueOnSearch, a search instead puts the album in the download queue
//   (state.lidarr.queue), as a grab would; nothing is imported until a test does it.
// - GET /queue/details: QueueDetailsController (unpaged list of QueueResource, one record per album of
//   a download). state.lidarrQueueDown makes it fail.
// - state.lidarrScanDelayMs > 0 runs the refresh+scan later, like Lidarr's command queue does.
function lidarrSim(state, { RADIOHEAD, OK_COMPUTER }) {
  const IN_LIDARR_ARTIST = '11111111-1111-4111-8111-111111111111';
  const FILTERED_SINGLE = '22222222-2222-4222-8222-000000000003';
  const MOON = '33333333-3333-4333-8333-000000000001';
  const MONITOR_TYPES = ['all', 'future', 'missing', 'existing', 'latest', 'first', 'none', 'unknown'];
  const NEW_ITEM_TYPES = ['all', 'none', 'new'];
  let nextId = 100;

  // An artist that's already in Lidarr, with one monitored and one unmonitored album.
  const artists = [
    { id: 7, artistName: 'In Lidarr Band', foreignArtistId: IN_LIDARR_ARTIST, overview: 'Already on the server.', monitored: true, monitorNewItems: 'all', qualityProfileId: 1, metadataProfileId: 1, path: '/music/In Lidarr Band', rootFolderPath: '/music', addOptions: null, images: [{ coverType: 'poster', url: '/MediaCover/7/poster.jpg', remoteUrl: 'http://img/ilb.jpg' }] },
  ];
  const auto = () => ({ addType: 'automatic', searchForNewAlbum: false });
  const albums = [
    { id: 71, artistId: 7, title: 'Old One', foreignAlbumId: '22222222-2222-4222-8222-000000000001', monitored: true, albumType: 'Album', secondaryTypes: [], releaseDate: '2001-03-01T00:00:00Z', addOptions: auto(), images: [{ coverType: 'cover', url: '/MediaCover/Albums/71/cover.jpg', remoteUrl: 'http://img/old.jpg' }], statistics: { trackFileCount: 10, totalTrackCount: 10 } },
    { id: 72, artistId: 7, title: 'New Live One', foreignAlbumId: '22222222-2222-4222-8222-000000000002', monitored: false, albumType: 'Album', secondaryTypes: ['Live'], releaseDate: '2024-09-01T00:00:00Z', addOptions: auto(), images: [], statistics: { trackFileCount: 0, totalTrackCount: 12 } },
  ];
  // What /album/lookup knows (AlbumResource without id, artist embedded).
  const catalogue = [
    { title: 'OK Computer', foreignAlbumId: OK_COMPUTER, releaseDate: '1997-05-21T00:00:00Z', albumType: 'Album', secondaryTypes: [], artist: { artistName: 'Radiohead', foreignArtistId: RADIOHEAD } },
    // Not in Lidarr although the artist is: the metadata profile doesn't include singles.
    { title: 'Filtered Single', foreignAlbumId: FILTERED_SINGLE, releaseDate: '2025-01-10T00:00:00Z', albumType: 'Single', secondaryTypes: [], artist: { artistName: 'In Lidarr Band', foreignArtistId: IN_LIDARR_ARTIST } },
  ];
  // What an artist refresh pulls in (after the metadata profile filter).
  const discography = {
    [RADIOHEAD]: [
      catalogue[0],
      { title: 'A Moon Shaped Pool', foreignAlbumId: MOON, releaseDate: '2016-05-08T00:00:00Z', albumType: 'Album', secondaryTypes: [] },
    ],
  };
  const commands = []; // every search that ran, from the API or queued by Lidarr itself
  // Download queue. Shape: Lidarr.Api.V1/Queue/QueueResource.cs (enums camelCase via STJson).
  const queue = [];
  let nextQueueId = 5000;
  const queueRecord = (album, extra = {}) => ({
    id: nextQueueId++, artistId: album.artistId, albumId: album.id,
    quality: { quality: { id: 6, name: 'FLAC' }, revision: { version: 1, real: 0, isRepack: false } },
    customFormats: [], customFormatScore: 0, size: 300000000, title: `${album.title} [FLAC]`, sizeleft: 150000000,
    timeleft: '00:05:00', estimatedCompletionTime: new Date(Date.now() + 300000).toISOString(), added: new Date().toISOString(),
    status: 'downloading', trackedDownloadStatus: 'ok', trackedDownloadState: 'downloading', statusMessages: [],
    downloadId: `SABnzbd_nzo_${album.id}`, protocol: 'usenet', downloadClient: 'SABnzbd', downloadClientHasPostImportCategory: false,
    indexer: 'NZBgeek', outputPath: '', trackFileCount: 0, trackHasFileCount: 0, downloadForced: false,
    ...extra,
  });

  const albumsOf = (artistId) => albums.filter((a) => a.artistId === artistId);
  // Images as the v1 API returns them for tracked items (MediaCoverService.ConvertToLocalUrls):
  // `url` becomes a path on Lidarr itself; with no stored images, covers found in Lidarr's disk cache
  // are listed with `remoteUrl` set to the local file path (PopulateCoverWithCache).
  const localCovers = (kind, id, images) => {
    const folder = kind === 'album' ? `/MediaCover/Albums/${id}` : `/MediaCover/${id}`;
    const list = images?.length
      ? images
      : (state.lidarrDiskCovers?.[`${kind}:${id}`] ?? []).map((coverType) => ({ coverType, remoteUrl: `/config${folder}/${coverType}.jpg` }));
    return list.map((i) => ({ ...i, url: `${folder}/${i.coverType}.jpg?lastWrite=638600000000000000` }));
  };
  const albumResource = (a) => ({ ...a, images: localCovers('album', a.id, a.images) });
  const artistResource = (a) => {
    const own = albumsOf(a.id);
    const sum = (k, list = own) => list.reduce((n, x) => n + x.statistics[k], 0);
    // trackCount: tracks of monitored released albums, plus any with files (ArtistStatisticsRepository).
    const counted = own.filter((x) => (x.monitored && new Date(x.releaseDate) <= new Date()) || x.statistics.trackFileCount > 0);
    return { ...a, images: localCovers('artist', a.id, a.images), statistics: { albumCount: own.length, trackFileCount: sum('trackFileCount'), trackCount: sum('totalTrackCount', counted), totalTrackCount: sum('totalTrackCount') } };
  };
  const validation = (send, propertyName, errorMessage) => send([{ propertyName, errorMessage, severity: 'error' }], 400);
  const later = (fn) => (state.lidarrScanDelayMs ? setTimeout(fn, state.lidarrScanDelayMs) : fn());

  function runCommand(cmd) {
    const artistMonitored = (a) => artists.find((x) => x.id === a.artistId)?.monitored;
    let ids = [];
    if (cmd.name === 'AlbumSearch') ids = cmd.albumIds; // searches regardless of monitoring
    if (cmd.name === 'MissingAlbumSearch') {
      ids = albums
        .filter((a) => a.monitored && artistMonitored(a) && (cmd.artistId == null || a.artistId === cmd.artistId))
        .filter((a) => a.statistics.trackFileCount === 0 && new Date(a.releaseDate) <= new Date())
        .map((a) => a.id);
    }
    commands.push({ ...cmd, searchedAlbumIds: ids });
    if (state.lidarrQueueOnSearch) {
      for (const a of albums) if (ids.includes(a.id) && !queue.some((q) => q.albumId === a.id)) queue.push(queueRecord(a));
    } else if (!state.lidarrNoDownloads) {
      for (const a of albums) if (ids.includes(a.id)) a.statistics.trackFileCount = a.statistics.totalTrackCount;
    }
  }

  function setAlbumMonitoredStatus(artist, opts) {
    const list = opts.albumsToMonitor ?? [];
    const monitor = opts.monitor ?? 'unknown';
    if (monitor === 'unknown' && !list.length) return;
    for (const a of albumsOf(artist.id)) {
      if (list.length) a.monitored = list.includes(a.foreignAlbumId);
      else if (monitor === 'all') a.monitored = true;
      else if (monitor === 'none') a.monitored = false;
      else throw new Error(`mock: monitor "${monitor}" not modelled`);
    }
  }

  // RefreshArtistService (new albums: ShouldMonitorNewAlbum) + DiskScan → ArtistScannedHandler.
  function refreshAndScan(artist) {
    for (const remote of discography[artist.foreignArtistId] ?? []) {
      if (albums.some((a) => a.foreignAlbumId === remote.foreignAlbumId)) continue;
      albums.push({ ...remote, artist: undefined, id: nextId++, artistId: artist.id, monitored: artist.monitorNewItems === 'all', addOptions: auto(), images: [], statistics: { trackFileCount: 0, totalTrackCount: 12 } });
    }
    scan(artist);
  }
  function scan(artist) {
    const opts = artist.addOptions;
    if (opts) {
      setAlbumMonitoredStatus(artist, opts);
      if (opts.searchForMissingAlbums) runCommand({ name: 'MissingAlbumSearch', artistId: artist.id, queuedBy: 'lidarr' });
      artist.addOptions = null;
      return;
    }
    const flagged = albumsOf(artist.id).filter((a) => a.addOptions.searchForNewAlbum);
    flagged.forEach((a) => (a.addOptions.searchForNewAlbum = false));
    if (flagged.length) runCommand({ name: 'AlbumSearch', albumIds: flagged.map((a) => a.id), queuedBy: 'lidarr' });
  }

  // AddArtistService.SetPropertiesAndValidate + insert. Returns an error string or the artist.
  function insertArtist(res) {
    const opts = res.addOptions ?? {};
    if (!res.qualityProfileId || !res.metadataProfileId) return 'QualityProfileId/MetadataProfileId';
    if (!res.path && !res.rootFolderPath) return 'RootFolderPath';
    if (opts.monitor && !MONITOR_TYPES.includes(opts.monitor)) return 'AddOptions.Monitor';
    if (res.monitorNewItems && !NEW_ITEM_TYPES.includes(res.monitorNewItems)) return 'MonitorNewItems';
    const artist = {
      ...res,
      ...(state.lidarrArtistNoImages ? { images: [] } : {}),
      id: nextId++,
      path: res.path ?? `${res.rootFolderPath}/${res.artistName}`,
      monitored: opts.monitor === 'none' ? false : Boolean(res.monitored),
      monitorNewItems: res.monitorNewItems ?? 'all',
      addOptions: { monitor: opts.monitor ?? 'unknown', albumsToMonitor: opts.albumsToMonitor ?? [], searchForMissingAlbums: Boolean(opts.searchForMissingAlbums) },
    };
    artists.push(artist);
    return artist;
  }

  function handle(method, path, q, body, send) {
    if (path === '/artist' && method === 'GET') {
      const mbId = q.get('mbId');
      return send(artists.filter((a) => !mbId || a.foreignArtistId === mbId).map(artistResource));
    }
    let m = path.match(/^\/artist\/(\d+)$/);
    if (m && method === 'GET') {
      const a = artists.find((x) => x.id === Number(m[1]));
      return a ? send(artistResource(a)) : send({ message: 'NotFound' }, 404);
    }
    if (path === '/artist/editor' && method === 'PUT') {
      const picked = artists.filter((a) => body.artistIds.includes(a.id));
      for (const a of picked) {
        if (body.monitored != null) a.monitored = body.monitored;
        if (body.monitorNewItems != null) a.monitorNewItems = body.monitorNewItems;
      }
      return send(picked.map(artistResource), 202);
    }
    if (path === '/artist' && method === 'POST') {
      if (artists.some((a) => a.foreignArtistId === body.foreignArtistId)) return validation(send, 'ForeignArtistId', 'This artist has already been added');
      const artist = insertArtist(body);
      if (typeof artist === 'string') return validation(send, artist, 'Invalid');
      send(artistResource(artist), 201);
      later(() => refreshAndScan(artist));
      return;
    }

    if (path === '/album/lookup') {
      const term = q.get('term') ?? '';
      if (term.startsWith('lidarr:')) return send(catalogue.filter((c) => `lidarr:${c.foreignAlbumId}` === term));
      if (/showing teeth/i.test(term)) {
        const st = { artistName: 'Showing Teeth', foreignArtistId: '55555555-5555-4555-8555-000000000001', images: [{ coverType: 'poster', url: '/MediaCoverProxy/st/p.jpg', remoteUrl: 'http://img/st.jpg' }] };
        return send([
          { title: 'Labyrinth', foreignAlbumId: '55555555-5555-4555-8555-000000000002', releaseDate: '2024-03-01T00:00:00Z', albumType: 'Single', secondaryTypes: [], artist: st },
          { title: 'RIP', foreignAlbumId: '55555555-5555-4555-8555-000000000003', releaseDate: '2023-10-01T00:00:00Z', albumType: 'Single', secondaryTypes: [], artist: st },
        ]);
      }
      if (/tiny obscure band/i.test(term)) return send([]);
      return send([catalogue[0]]);
    }
    // GET /album doesn't embed the artist (AlbumController.GetAlbums → MapToResource(..., false)).
    if (path === '/album' && method === 'GET') {
      if (q.get('artistId')) return send(albumsOf(Number(q.get('artistId'))).map(albumResource));
      if (q.get('foreignAlbumId')) return send(albums.filter((a) => a.foreignAlbumId === q.get('foreignAlbumId')).map(albumResource));
      return send(albums.map(albumResource));
    }
    if (path === '/album/monitor' && method === 'PUT') {
      const picked = albums.filter((a) => body.albumIds.includes(a.id));
      picked.forEach((a) => (a.monitored = body.monitored));
      return send(picked, 202);
    }
    if (path === '/album' && method === 'POST') {
      const info = catalogue.find((c) => c.foreignAlbumId === body.foreignAlbumId);
      if (!info) return validation(send, 'ForeignAlbumId', 'An album with this ID was not found');
      if (albums.some((a) => a.foreignAlbumId === body.foreignAlbumId)) return validation(send, 'ForeignAlbumId', 'This album has already been added.');
      if (!body.artist?.foreignArtistId) return validation(send, 'Artist', "'Artist' must not be empty.");
      const albumOpts = { addType: 'manual', searchForNewAlbum: Boolean(body.addOptions?.searchForNewAlbum) };
      let artist = artists.find((a) => a.foreignArtistId === info.artist.foreignArtistId);
      if (!artist) {
        artist = insertArtist(body.artist);
        if (typeof artist === 'string') return validation(send, `Artist.${artist}`, 'Invalid');
        if (artist.addOptions.searchForMissingAlbums) albumOpts.searchForNewAlbum = false;
      }
      const album = { ...info, artist: undefined, id: nextId++, artistId: artist.id, monitored: Boolean(body.monitored), addOptions: albumOpts, images: [], statistics: { trackFileCount: 0, totalTrackCount: 12 } };
      albums.push(album);
      send({ ...album, artist: artistResource(artist) }, 201);
      later(() => refreshAndScan(artist));
      return;
    }

    if (path === '/command' && method === 'POST') {
      if (!['AlbumSearch', 'MissingAlbumSearch'].includes(body.name)) return send({ message: `mock: command ${body.name} not modelled` }, 400);
      runCommand({ ...body, queuedBy: 'api' });
      return send({ id: commands.length, name: body.name, status: 'queued' }, 201);
    }
    if (path === '/queue/details' && method === 'GET') {
      if (state.lidarrQueueDown) return send({ message: 'Database is locked' }, 500);
      const strip = (r) => ({ ...r, artist: null, album: null }); // includeArtist/includeAlbum=false
      return send(queue.map(strip));
    }
    if (path === '/rootfolder') return send([{ path: '/music', defaultQualityProfileId: 1, defaultMetadataProfileId: 1 }]);
    if (path === '/qualityprofile' || path === '/metadataprofile') return send([{ id: 1 }]);
    return false;
  }

  state.lidarr = { artists, albums, commands, queue, queueRecord, scan: (id) => scan(artists.find((a) => a.id === id)) };
  return { handle };
}

// ---- Jellyseerr status fixtures ----
// One title per status case. mediaInfo.status codes: 1 unknown, 2 pending, 3 processing,
// 4 partially available, 5 available, 6 blocklisted, 7 deleted (server/constants/media.ts).
// DownloadingItem.status is the Sonarr/Radarr QueueStatus (camelCase); stalled torrents are 'warning'.
// Media and Season rows carry createdAt/updatedAt (ISO strings); updatedAt moves when status changes.
const DAY = 24 * 60 * 60 * 1000;
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();
const dl = (over) => ({
  mediaType: 'movie',
  externalId: 12,
  size: 4000,
  sizeLeft: 1000,
  status: 'downloading',
  timeLeft: '00:10:00',
  estimatedCompletionTime: '2026-02-01T00:10:00.000Z',
  title: 'Release.Name.1080p',
  downloadId: 'SABnzbd_nzo_1',
  ...over,
});
// The Media entity always serializes its media-server columns; Seerr's Jellyfin scanner fills
// jellyfinMediaId (Jellyfin item Id, 32 lowercase hex), Plex fills ratingKey instead.
const media = (status, downloadStatus = [], extra = {}) => ({
  id: 500 + status,
  status,
  status4k: 1,
  serviceId: 0,
  externalServiceId: 12,
  ratingKey: null,
  ratingKey4k: null,
  jellyfinMediaId: null,
  jellyfinMediaId4k: null,
  downloadStatus,
  downloadStatus4k: [],
  createdAt: ago(1),
  updatedAt: ago(1),
  ...extra,
});
const tvEp = (seasonNumber, e, over = {}) =>
  dl({
    mediaType: 'tv',
    externalId: 40,
    size: 10000,
    sizeLeft: 2500,
    downloadId: `qbit_S0${seasonNumber}`,
    episode: { seasonNumber, episodeNumber: e, absoluteEpisodeNumber: seasonNumber * 10 + e, id: 900 + seasonNumber * 10 + e },
    ...over,
  });
const tmdbSeasons = (n) =>
  Array.from({ length: n + 1 }, (_, i) => ({ id: 3700 + i, seasonNumber: i, name: i ? `Season ${i}` : 'Specials', episodeCount: 8, airDate: '2020-01-01' }));
// A MediaRequest as it appears in mediaInfo.requests on Seerr's /tv/{id}: its SeasonRequest rows
// (seasonNumber + MediaRequestStatus) are eager-loaded; requestedBy/modifiedBy are User.filter().
let seerrRequestId = 300;
const seerrRequest = (status, seasons, over = {}) => ({
  id: seerrRequestId++,
  status,
  createdAt: ago(0.01),
  updatedAt: ago(0.01),
  type: 'tv',
  is4k: false,
  serverId: 0,
  profileId: 6,
  rootFolder: '/tv',
  languageProfileId: 1,
  tags: [],
  isAutoRequest: false,
  requestedBy: { id: 7, displayName: 'kid' },
  modifiedBy: status === 2 ? { id: 1, displayName: 'admin' } : null,
  seasonCount: seasons.length,
  seasons: seasons.map(([seasonNumber, st], i) => ({ id: i + 1, seasonNumber, status: st, createdAt: ago(0.01), updatedAt: ago(0.01) })),
  ...over,
});
const season = (seasonNumber, status, updatedAt = ago(1)) => ({ id: seasonNumber, seasonNumber, status, status4k: 1, createdAt: updatedAt, updatedAt });
const SEERR_STATUS_TITLES = [
  { id: 604, mediaType: 'movie', title: 'Downloading Movie', releaseDate: '2003-05-15', mediaInfo: media(3, [dl()], { updatedAt: ago(10) }) },
  { id: 605, mediaType: 'movie', title: 'Searching Movie', releaseDate: '2003-11-05', mediaInfo: media(3, []) },
  { id: 606, mediaType: 'movie', title: 'Delayed Movie', releaseDate: '2004-01-01', mediaInfo: media(3, [dl({ status: 'delay', sizeLeft: 4000 })], { updatedAt: ago(10) }) },
  { id: 607, mediaType: 'movie', title: 'Pending Movie', releaseDate: '2005-01-01', mediaInfo: media(2, [], { updatedAt: ago(10) }) },
  { id: 608, mediaType: 'movie', title: 'Blocklisted Movie', releaseDate: '2006-01-01', mediaInfo: media(6) },
  { id: 609, mediaType: 'movie', title: 'Untracked Movie', releaseDate: '2007-01-01' },
  { id: 610, mediaType: 'movie', title: 'Not Found Movie', releaseDate: '2008-01-01', mediaInfo: media(3, [], { updatedAt: ago(4) }) },
  { id: 611, mediaType: 'movie', title: 'Stalled Movie', releaseDate: '2009-01-01', mediaInfo: media(3, [dl({ status: 'warning', timeLeft: undefined, sizeLeft: 3000 })]) },
  { id: 612, mediaType: 'movie', title: 'Failed Movie', releaseDate: '2010-01-01', mediaInfo: media(3, [dl({ status: 'failed' }), dl({ status: 'delay', downloadId: 'x' })]) },
  {
    id: 613,
    mediaType: 'movie',
    title: 'Mixed Movie',
    releaseDate: '2011-01-01',
    mediaInfo: media(3, [dl({ status: 'warning', downloadId: 'a', sizeLeft: 4000 }), dl({ status: 'downloading', downloadId: 'b', sizeLeft: 2000 })]),
  },
  {
    id: 1399,
    mediaType: 'tv',
    name: 'Season Show',
    firstAirDate: '2011-04-17',
    seasons: [0, 1, 2, 3, 4, 5, 6, 7].map((n) => ({ id: 3620 + n, seasonNumber: n, name: n ? `Season ${n}` : 'Specials', episodeCount: 10, airDate: '2011-04-17' })),
    mediaInfo: media(
      3,
      // Season 2 is a season pack: Sonarr lists every episode separately, all with the same downloadId.
      // Season 6 is a stalled torrent.
      [tvEp(2, 1), tvEp(2, 2), tvEp(6, 1, { status: 'warning', timeLeft: undefined })],
      {
        updatedAt: ago(10),
        seasons: [season(1, 5), season(2, 3), season(3, 3), season(4, 2, ago(10)), season(6, 3), season(7, 3, ago(5))],
      },
    ),
  },
  // Just requested and auto-approved: Seerr has no mediaInfo.seasons rows yet (only a Sonarr or
  // Jellyfin scan creates them), so the requested seasons exist only in mediaInfo.requests.
  {
    id: 1400,
    mediaType: 'tv',
    name: 'Just Requested Show',
    firstAirDate: '2020-01-01',
    seasons: tmdbSeasons(4),
    mediaInfo: media(3, [tvEp(1, 1, { externalId: 41 }), tvEp(1, 2, { externalId: 41 })], {
      id: 1400,
      updatedAt: ago(0.01),
      seasons: [],
      requests: [seerrRequest(2, [[1, 2], [2, 2], [3, 2]])],
    }),
  },
  // Waiting for approval; a declined request and a 4K request don't hold their seasons.
  {
    id: 1401,
    mediaType: 'tv',
    name: 'Pending Request Show',
    firstAirDate: '2020-01-01',
    seasons: tmdbSeasons(4),
    mediaInfo: media(2, [], {
      id: 1401,
      seasons: [],
      requests: [seerrRequest(1, [[1, 1], [2, 1]]), seerrRequest(3, [[3, 3]]), seerrRequest(1, [[4, 1]], { is4k: true })],
    }),
  },
  // Media and season status reset to 1 (unknown) while requests are open; one failed to reach Sonarr.
  {
    id: 1402,
    mediaType: 'tv',
    name: 'Unsynced Show',
    firstAirDate: '2020-01-01',
    seasons: tmdbSeasons(3),
    mediaInfo: media(1, [], {
      id: 1402,
      seasons: [season(1, 1)],
      requests: [seerrRequest(2, [[1, 2]]), seerrRequest(4, [[2, 2]])],
    }),
  },
  // In Jellyfin. Seerr's Jellyfin scanner set jellyfinMediaId from the item Id; with 4K enabled the
  // 4K copy is a separate Jellyfin item. Media.setPlexUrls (AfterLoad) adds mediaUrl from the id.
  {
    id: 614,
    mediaType: 'movie',
    title: 'Ready Movie',
    releaseDate: '2012-01-01',
    mediaInfo: media(5, [], {
      id: 614,
      status4k: 5,
      jellyfinMediaId: 'A1B2C3D4E5F60718293A4B5C6D7E8F90',
      jellyfinMediaId4k: 'ffffeeeeddddccccbbbbaaaa99998888',
      mediaUrl: 'http://jellyfin.local/web/index.html#!/details?id=A1B2C3D4E5F60718293A4B5C6D7E8F90&context=home&serverId=abc',
    }),
  },
  // Deleted from Jellyfin while still processing: availability sync sets status 7 but keeps the id.
  { id: 615, mediaType: 'movie', title: 'Removed Movie', releaseDate: '2013-01-01', mediaInfo: media(7, [], { id: 615, jellyfinMediaId: '0123456789abcdef0123456789abcdef' }) },
  // Seerr on Emby stores Emby's numeric item id in the same column.
  { id: 616, mediaType: 'movie', title: 'Emby Movie', releaseDate: '2014-01-01', mediaInfo: media(5, [], { id: 616, jellyfinMediaId: '48213' }) },
  // Only the 4K copy is in the library (status4k 5); the non-4K id is null.
  { id: 617, mediaType: 'movie', title: 'Only 4K Movie', releaseDate: '2015-01-01', mediaInfo: media(1, [], { id: 617, status4k: 5, jellyfinMediaId4k: 'eeeeddddccccbbbbaaaa999988887777' }) },
  {
    id: 1404,
    mediaType: 'tv',
    name: 'Partial Show',
    firstAirDate: '2020-01-01',
    seasons: tmdbSeasons(2),
    mediaInfo: media(4, [], {
      id: 1404,
      jellyfinMediaId: '9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a',
      seasons: [season(1, 5), season(2, 1)],
    }),
  },
  // A queue item Sonarr couldn't tie to an episode (QueueResource.episode is null).
  {
    id: 1403,
    mediaType: 'tv',
    name: 'Unmatched Queue Show',
    firstAirDate: '2020-01-01',
    seasons: tmdbSeasons(3),
    mediaInfo: media(3, [tvEp(1, 1, { externalId: 43, episode: null })], {
      id: 1403,
      seasons: [season(1, 3), season(2, 3), season(3, 5)],
    }),
  },
];
// Seerr's search results and a request's own `media` don't load the requests relation;
// only GET /movie/{id} and /tv/{id} do (Media.getMedia: relations { requests, issues }).
function withoutRequests(m) {
  if (!m) return m;
  const { requests, ...rest } = m;
  return rest;
}
const seerrSearchResult = ({ seasons, mediaInfo, ...t }) => (mediaInfo ? { ...t, mediaInfo: withoutRequests(mediaInfo) } : t);

// ---- Jellyseerr users simulator ----
// Follows Seerr v3.5.1 (seerr-team/seerr, server/routes/user/index.ts, usersettings.ts, entity/User.ts):
// - GET /user: { pageInfo, results: User[] } (admin key sees email too; settings never included).
// - POST /user/import-from-jellyfin { jellyfinUserIds }: 201 with ONLY the newly created users; ids are
//   normalized (no dashes, lowercase, must be 32 hex) and already-imported ones are skipped silently.
//   An id Jellyfin doesn't know creates a user with no email, which fails to save (500).
//   New users get settings.main.defaultPermissions.
// - GET /user/:id/settings/main: user's fields plus global* quota defaults.
// - POST /user/:id/settings/main: overwrites username/locale/regions/language/watchlist fields from the body
//   (a missing field is written as missing), and the four quota fields only when the target user lacks
//   MANAGE_USERS and isn't the caller. The response leaves the quota fields out.
// - GET /user/:id/quota: QuotaResponse from User.getQuota(): limit = user ?? global (0 when the user can
//   bypass), used counted over the last `days` days, remaining only when limited.
const MANAGE_USERS = 8;
const SEERR_DEFAULT_PERMISSIONS = 32 + 128; // REQUEST + AUTO_APPROVE, as an owner might set "Default Permissions"

function seerrUsersSim(state) {
  state.seerr ??= {
    nextId: 20,
    globalQuotas: { movie: { quotaLimit: 10, quotaDays: 7 }, tv: { quotaLimit: 5, quotaDays: 14 } },
    // Jellyfin's /Users as Seerr sees it (Guid "N" format: 32 lowercase hex).
    jellyfinUsers: [
      { Id: 'c0ffee00c0ffee00c0ffee00c0ffee00', Name: 'Grandma' },
      { Id: 'd00dfeedd00dfeedd00dfeedd00dfeed', Name: 'Cousin' },
      { Id: 'abcabcabcabcabcabcabcabcabcabc12', Name: 'Uncle' },
    ],
    users: [
      // Jellyseerr stores Jellyfin ids without dashes, sometimes in different case.
      { id: 7, jellyfinUserId: 'BBBB2222', username: 'kid', permissions: 32, settings: {} },
      {
        id: 8, jellyfinUserId: 'c0ffee00c0ffee00c0ffee00c0ffee00', jellyfinUsername: 'Grandma', username: null,
        email: 'grandma@example.com', permissions: SEERR_DEFAULT_PERMISSIONS,
        movieQuotaLimit: 3, movieQuotaDays: 30, tvQuotaLimit: null, tvQuotaDays: null,
        settings: { locale: 'nl', discoverRegion: 'NL', streamingRegion: 'NL', originalLanguage: 'nl', watchlistSyncMovies: true, watchlistSyncTv: false },
      },
      // Has Manage Users, so Seerr ignores quota edits and lets them bypass quotas.
      { id: 9, jellyfinUserId: 'abcabcabcabcabcabcabcabcabcabc12', jellyfinUsername: 'Uncle', email: 'Uncle', permissions: 32 | MANAGE_USERS, settings: {} },
    ],
    // Requests counted inside each user's quota window (Seerr counts movie requests and TV *seasons*).
    used: { 8: { movie: 2, tv: 4 } },
  };
  const s = state.seerr;
  const norm = (v) => {
    const n = String(v ?? '').replace(/-/g, '').toLowerCase();
    return /^[0-9a-f]{32}$/.test(n) ? n : null;
  };
  // The API key acts as the admin, so filterMany(showFiltered) keeps email; settings never serializes.
  const publicUser = ({ settings, ...u }) => u;
  const settingsFields = ['locale', 'discoverRegion', 'streamingRegion', 'originalLanguage', 'watchlistSyncMovies', 'watchlistSyncTv'];

  function handle(method, p, body, send) {
    if (p === '/api/v1/user' && method === 'GET') {
      return send({ pageInfo: { pages: 1, pageSize: 1000, results: s.users.length, page: 1 }, results: s.users.map(publicUser) });
    }
    if (p === '/api/v1/user/import-from-jellyfin' && method === 'POST') {
      const created = [];
      for (const raw of body?.jellyfinUserIds ?? []) {
        const id = norm(raw);
        if (!id) continue;
        if (s.users.some((u) => u.jellyfinUserId === id)) continue;
        const jf = s.jellyfinUsers.find((j) => norm(j.Id) === id);
        if (!jf) return send({ message: 'SQLITE_CONSTRAINT: NOT NULL constraint failed: user.email' }, 500);
        const now = new Date().toISOString();
        const user = {
          id: s.nextId++, jellyfinUsername: jf.Name, jellyfinUserId: jf.Id, email: jf.Name, username: null,
          permissions: SEERR_DEFAULT_PERMISSIONS, avatar: `/avatarproxy/${jf.Id}`, userType: 3,
          createdAt: now, updatedAt: now, requestCount: 0,
        };
        s.users.push(user);
        created.push(publicUser(user));
      }
      return send(created, 201);
    }
    const m = p.match(/^\/api\/v1\/user\/(\d+)\/(settings\/main|quota)$/);
    if (!m) return false;
    const user = s.users.find((u) => u.id === Number(m[1]));
    if (!user) return send({ message: 'User not found.' }, 404);
    const g = s.globalQuotas;
    if (m[2] === 'quota' && method === 'GET') {
      const bypass = (user.permissions & (MANAGE_USERS | 2)) !== 0;
      const part = (kind) => {
        const limit = bypass ? 0 : (user[`${kind}QuotaLimit`] ?? g[kind].quotaLimit);
        const days = user[`${kind}QuotaDays`] ?? g[kind].quotaDays;
        const used = limit ? (s.used[user.id]?.[kind] ?? 0) : 0;
        return { days, limit, used, remaining: limit ? Math.max(0, limit - used) : undefined, restricted: !!(limit && limit - used <= 0) };
      };
      return send({ movie: part('movie'), tv: part('tv') });
    }
    if (m[2] === 'settings/main' && method === 'GET') {
      return send({
        username: user.username, email: user.email,
        ...Object.fromEntries(settingsFields.map((k) => [k, user.settings?.[k]])),
        movieQuotaLimit: user.movieQuotaLimit, movieQuotaDays: user.movieQuotaDays,
        tvQuotaLimit: user.tvQuotaLimit, tvQuotaDays: user.tvQuotaDays,
        globalMovieQuotaDays: g.movie.quotaDays, globalMovieQuotaLimit: g.movie.quotaLimit,
        globalTvQuotaDays: g.tv.quotaDays, globalTvQuotaLimit: g.tv.quotaLimit,
      });
    }
    if (m[2] === 'settings/main' && method === 'POST') {
      user.username = body.username;
      user.email = body.email || user.jellyfinUsername || user.email;
      // Caller is the API key's user (id 1) since Twuanflix sends no X-Api-User here.
      if (!(user.permissions & MANAGE_USERS) && user.id !== 1) {
        for (const k of ['movieQuotaDays', 'movieQuotaLimit', 'tvQuotaDays', 'tvQuotaLimit']) user[k] = body[k];
      }
      user.settings = Object.fromEntries(settingsFields.map((k) => [k, body[k]]));
      return send({ username: user.username, ...user.settings, email: user.email });
    }
    return false;
  }
  return { handle };
}
