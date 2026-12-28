// Fake Jellyfin admin API for the invites feature (users and libraries), shaped like Jellyfin 10.9-10.11.
// Sources: Jellyfin.Api/Controllers/UserController.cs, LibraryStructureController.cs,
// Jellyfin.Server.Implementations/Users/UserManager.cs, MediaBrowser.Model/Users/UserPolicy.cs,
// MediaBrowser.Model/Dto/{UserDto,VirtualFolderInfo}.cs, Jellyfin.Data User.AddDefaultPermissions.
//
// Behaviour copied from the real server:
// - only `Authorization: MediaBrowser Token="..."` is read (10.11 with legacy auth off); bad key -> 401, empty body
// - ids are 32 lowercase hex ("N" format) on the way out; paths accept dashed or undashed
// - JSON omits nulls (JsonIgnoreCondition.WhenWritingNull)
// - POST /Users/New: duplicate (case-insensitive) or invalid names throw ArgumentException -> 400 text/plain
//   "Error processing request." (outside development mode)
// - POST /Users/{id}/Policy replaces the WHOLE policy: fields left out take UserPolicy's constructor defaults.
//   AuthenticationProviderId / PasswordResetProviderId are [Required] -> 400 ProblemDetails when missing.
//   Disabling an admin -> 403. Success -> 204.
// Rescans (checked against 10.9.11, 10.11.0 and 12.2: LibraryController.cs, ItemRefreshController.cs, ItemsController.cs):
// - POST /Library/Refresh: queues the scan task and answers 204 with no body at once; a running scan is restarted
// - POST /Library/Media/Updated: body { Updates: [{ Path, UpdateType }] } required (400 ProblemDetails if missing);
//   a null Path throws ArgumentException -> 400 "Error processing request."; otherwise 204
// - GET /Items with an API key: no userId needed, sees every library; { Items, TotalRecordCount, StartIndex }.
//   Path is only sent when Fields includes Path
// - POST /Items/{id}/Refresh: 204 (queued), 404 ProblemDetails for an unknown id; query names are case-insensitive
import http from 'node:http';

const AUTH_PROVIDER = 'Jellyfin.Server.Implementations.Users.DefaultAuthenticationProvider';
const RESET_PROVIDER = 'Jellyfin.Server.Implementations.Users.DefaultPasswordResetProvider';
const SERVER_ID = 'f2a1c0de5e4b4c3a9d8e7f6a5b4c3d2e';

/** What a missing field becomes when Jellyfin deserializes a UserPolicy body (its constructor defaults). */
const POLICY_CTOR_DEFAULTS = {
  IsAdministrator: false, IsHidden: true, EnableCollectionManagement: false, EnableSubtitleManagement: false,
  EnableLyricManagement: false, IsDisabled: false, BlockedTags: [], AllowedTags: [], EnableUserPreferenceAccess: true,
  AccessSchedules: [], BlockUnratedItems: [], EnableRemoteControlOfOtherUsers: false, EnableSharedDeviceControl: true,
  EnableRemoteAccess: true, EnableLiveTvManagement: true, EnableLiveTvAccess: true, EnableMediaPlayback: true,
  EnableAudioPlaybackTranscoding: true, EnableVideoPlaybackTranscoding: true, EnablePlaybackRemuxing: true,
  ForceRemoteSourceTranscoding: false, EnableContentDeletion: false, EnableContentDeletionFromFolders: [],
  EnableContentDownloading: true, EnableSyncTranscoding: true, EnableMediaConversion: true, EnabledDevices: [],
  EnableAllDevices: true, EnabledChannels: [], EnableAllChannels: true, EnabledFolders: [], EnableAllFolders: true,
  InvalidLoginAttemptCount: 0, LoginAttemptsBeforeLockout: -1, MaxActiveSessions: 0, EnablePublicSharing: true,
  RemoteClientBitrateLimit: 0, SyncPlayAccess: 'CreateAndJoinGroups',
};

/** The policy GET /Users/{id} returns for a freshly created user (AddDefaultPermissions + empty preferences).
 * AddDefaultPermissions (Jellyfin.Data/UserEntityExtensions.cs) differs from the DTO constructor on one field:
 * EnableLiveTvManagement is false. LoginAttemptsBeforeLockout is null in the database, returned as -1. */
const newUserPolicy = () => ({
  ...structuredClone(POLICY_CTOR_DEFAULTS),
  EnableLiveTvManagement: false,
  AuthenticationProviderId: AUTH_PROVIDER,
  PasswordResetProviderId: RESET_PROVIDER,
  BlockedChannels: [],
  BlockedMediaFolders: [],
});

const VALID_NAME = /^(?!\s)[\p{L}\p{Mn}\p{Nd}\p{Pc} \-'._@+]+(?<!\s)$/u; // 10.11 rule
const norm = (id) => String(id).replace(/-/g, '').toLowerCase();
let seq = 0;
const newId = () => (0xabc00000 + ++seq).toString(16).padStart(32, '0');

const LIBRARIES = [
  { Name: 'Music', CollectionType: 'music', Locations: ['/media/music'], ItemId: '7e64e319657a9516ec78490da03edccb' },
  { Name: 'Movies', CollectionType: 'movies', Locations: ['/media/movies'], ItemId: 'f137a2dd21bbc1b99aa5c0f6bf02a805' },
  { Name: 'Shows', CollectionType: 'tvshows', Locations: ['/media/tv'], ItemId: 'a656b907eb3a73532e40e44b968d0225' },
  { Name: 'Home videos', Locations: ['/media/home'], ItemId: '3d1f4c8a7b6e5d4c3b2a19087f6e5d4c' }, // "mixed": no CollectionType
];

// Music albums as Jellyfin has them (MusicAlbum is folder-based: Path is the album folder).
const ALBUMS = [
  { Id: '0b1e5c7d2a3f4e5d6c7b8a9f0e1d2c3b', Name: 'Kind of Blue', AlbumArtist: 'Miles Davis', Path: '/music/Miles Davis/Kind of Blue' },
  { Id: '1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f', Name: 'Abbey Road', AlbumArtist: 'The Beatles', Path: '/music/The Beatles/Abbey Road' },
  { Id: '2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f70', Name: 'Mellon Collie', AlbumArtist: 'The Smashing Pumpkins', Path: '/music/The Smashing Pumpkins/Mellon Collie' }, // has CD1/CD2 subfolders
  { Id: '3e4f5a6b7c8d9e0f1a2b3c4d5e6f7081', Name: 'Revolver', AlbumArtist: 'The Beatles', Path: '/music/The Beatles/Revolver' },
];

/** @param {{ apiKey: string }} opts */
export function startMockJellyfinAdmin({ apiKey }) {
  const calls = [];
  const state = {
    users: new Map(), // id -> { Name, Password, Policy, LastLoginDate? }
    failPolicy: false, // make POST /Users/{id}/Policy fail with 500
    failDelete: false,
    scans: 0, // POST /Library/Refresh calls
    mediaUpdates: [], // bodies of POST /Library/Media/Updated
    itemRefreshes: [], // { id, query } for POST /Items/{id}/Refresh
    albums: structuredClone(ALBUMS),
  };
  const addUser = (Name, Password, policy = {}) => {
    const id = newId();
    state.users.set(id, { Name, Password, Policy: { ...newUserPolicy(), ...policy } });
    return id;
  };
  // An existing admin (the owner) and a regular user in a restricted library set.
  const ownerId = addUser('Owner', 'x', { IsAdministrator: true, IsHidden: false });
  const momId = addUser('Mom', 'x', { EnableAllFolders: false, EnabledFolders: [LIBRARIES[0].ItemId], LoginAttemptsBeforeLockout: 5 });

  const userDto = (id) => {
    const u = state.users.get(id);
    return {
      Name: u.Name, ServerId: SERVER_ID, Id: id, HasPassword: Boolean(u.Password), HasConfiguredPassword: Boolean(u.Password),
      HasConfiguredEasyPassword: false, EnableAutoLogin: false,
      Configuration: { PlayDefaultAudioTrack: true, SubtitleLanguagePreference: '', DisplayMissingEpisodes: false, GroupedFolders: [],
        SubtitleMode: 'Default', DisplayCollectionsView: false, EnableLocalPassword: false, OrderedViews: [], LatestItemsExcludes: [],
        MyMediaExcludes: [], HidePlayedInLatest: true, RememberAudioSelections: true, RememberSubtitleSelections: true, EnableNextEpisodeAutoPlay: true },
      Policy: structuredClone(u.Policy),
    };
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body;
    try { body = raw ? JSON.parse(raw) : undefined; } catch { body = undefined; }
    calls.push({ method: req.method, path: url.pathname, search: url.search, body, headers: { ...req.headers } });

    const json = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(o)); };
    const text = (t, s) => { res.writeHead(s, { 'content-type': 'text/plain' }); res.end(t); };
    const empty = (s) => { res.writeHead(s); res.end(); };
    const problem = (errors) => json({ type: 'https://tools.ietf.org/html/rfc9110#section-15.5.1', title: 'One or more validation errors occurred.', status: 400, errors }, 400);

    const token = /^MediaBrowser\s/i.test(req.headers.authorization ?? '') ? req.headers.authorization.match(/Token="([^"]*)"/)?.[1] : undefined;
    if (token !== apiKey) return empty(401);

    const m = url.pathname.match(/^\/Users\/([0-9a-fA-F-]{32,36})(\/Policy)?$/);
    const id = m ? norm(m[1]) : undefined;

    if (req.method === 'GET' && url.pathname === '/Library/VirtualFolders') {
      return json(LIBRARIES.map((l) => ({
        Name: l.Name, Locations: l.Locations, ...(l.CollectionType ? { CollectionType: l.CollectionType } : {}),
        LibraryOptions: { Enabled: true, EnableRealtimeMonitor: true, PathInfos: l.Locations.map((Path) => ({ Path })), TypeOptions: [] },
        ItemId: l.ItemId, RefreshStatus: 'Idle',
      })));
    }
    if (req.method === 'POST' && url.pathname === '/Library/Refresh') {
      state.scans++;
      return empty(204);
    }
    if (req.method === 'POST' && url.pathname === '/Library/Media/Updated') {
      if (!body) return problem({ dto: ['The dto field is required.'] });
      const updates = body.Updates ?? [];
      if (updates.some((u) => u.Path == null)) return text('Error processing request.', 400);
      state.mediaUpdates.push(body);
      return empty(204);
    }
    if (req.method === 'GET' && url.pathname === '/Items') {
      const q = Object.fromEntries([...url.searchParams].map(([k, v]) => [k.toLowerCase(), v]));
      const types = (q.includeitemtypes ?? '').split(',').filter(Boolean);
      const fields = (q.fields ?? '').split(',');
      const items = (types.length === 0 || types.includes('MusicAlbum') ? state.albums : []).map((a) => ({
        Name: a.Name, ServerId: SERVER_ID, Id: a.Id, ...(fields.includes('Path') ? { Path: a.Path } : {}),
        IsFolder: true, Type: 'MusicAlbum', AlbumArtist: a.AlbumArtist, LocationType: 'FileSystem', MediaType: 'Unknown',
      }));
      return json({ Items: items, TotalRecordCount: items.length, StartIndex: 0 });
    }
    const refresh = url.pathname.match(/^\/Items\/([0-9a-fA-F-]{32,36})\/Refresh$/);
    if (req.method === 'POST' && refresh) {
      const itemId = norm(refresh[1]);
      if (!state.albums.some((a) => a.Id === itemId)) {
        return json({ type: 'https://tools.ietf.org/html/rfc9110#section-15.5.5', title: 'Not Found', status: 404 }, 404);
      }
      state.itemRefreshes.push({ id: itemId, query: Object.fromEntries([...url.searchParams].map(([k, v]) => [k.toLowerCase(), v])) });
      return empty(204);
    }
    if (req.method === 'GET' && url.pathname === '/Users') {
      return json([...state.users.keys()].sort((a, b) => state.users.get(a).Name.localeCompare(state.users.get(b).Name)).map(userDto));
    }
    if (req.method === 'POST' && url.pathname === '/Users/New') {
      if (!body || typeof body.Name !== 'string') return problem({ Name: ['The Name field is required.'] });
      const taken = [...state.users.values()].some((u) => u.Name.toUpperCase() === body.Name.toUpperCase());
      if (!VALID_NAME.test(body.Name) || taken) return text('Error processing request.', 400);
      return json(userDto(addUser(body.Name, body.Password ?? '')));
    }
    if (id && !m[2] && req.method === 'GET') {
      return state.users.has(id) ? json(userDto(id)) : text('User not found', 404);
    }
    if (id && !m[2] && req.method === 'DELETE') {
      if (state.failDelete) return text('Error processing request.', 500);
      if (!state.users.has(id)) return empty(404);
      state.users.delete(id);
      return empty(204);
    }
    if (id && m[2] && req.method === 'POST') {
      if (!state.users.has(id)) return empty(404);
      if (state.failPolicy) return text('Error processing request.', 500);
      if (!body) return problem({ newPolicy: ['The newPolicy field is required.'] });
      const missing = ['AuthenticationProviderId', 'PasswordResetProviderId'].filter((k) => !body[k]);
      if (missing.length) return problem(Object.fromEntries(missing.map((k) => [k, [`The ${k} field is required.`]])));
      const user = state.users.get(id);
      const next = { ...structuredClone(POLICY_CTOR_DEFAULTS), ...body };
      if (next.IsDisabled && user.Policy.IsAdministrator) return json('Administrators cannot be disabled.', 403);
      // UpdatePolicyAsync stores -1 as null (and GetUserDto returns null as -1); 0 means 3.
      if (next.LoginAttemptsBeforeLockout === 0) next.LoginAttemptsBeforeLockout = 3;
      next.EnabledFolders = (next.EnabledFolders ?? []).map(norm);
      next.BlockedChannels = user.Policy.BlockedChannels; // not written by UpdatePolicyAsync
      next.BlockedMediaFolders = user.Policy.BlockedMediaFolders;
      user.Policy = next;
      return empty(204);
    }
    return empty(404);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve({ port: server.address().port, calls, state, ids: { ownerId, momId }, libraries: LIBRARIES, close: () => server.close() }),
    );
  });
}
