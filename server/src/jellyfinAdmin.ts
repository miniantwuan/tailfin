// Jellyfin admin client for invites (list libraries, create limited users, disable/enable them) and for
// the librarian (rescans after tags are rewritten).
//
// Uses the server's Jellyfin API key (config.jellyfinAdminApiKey), never a user's token.
// Verified against Jellyfin 10.9.11, 10.10.7 and 10.11.0 source (Jellyfin.Api/Controllers/UserController.cs,
// LibraryStructureController.cs, Jellyfin.Server.Implementations/Users/UserManager.cs). The rescan calls were
// also checked against 12.2 (LibraryController.cs, ItemRefreshController.cs, ItemsController.cs).
//
// Auth: `Authorization: MediaBrowser Token="<key>"`. This is the only form accepted on all three versions
// regardless of settings; 10.11 only reads X-Emby-Token / api_key when EnableLegacyAuthorization is on.
// Jellyfin treats an API key as an administrator (CustomAuthenticationHandler gives it the Administrator role).
//
// Never put the API key or a password in an error message or log line.

import { config } from './config.js';
import { normalizeId } from './jellyfin.js';
import { requestJson, UpstreamError } from './http.js';

export interface JellyfinLibrary {
  id: string; // lowercase, no dashes
  name: string;
  collectionType?: string; // music, movies, tvshows, ... (absent for "mixed" libraries)
}

/**
 * `status` is the HTTP status Twuanflix should answer with: 400 bad input, 404 unknown user,
 * 409 name taken, 502 Jellyfin failed or refused the key, 503 invites not configured.
 */
export class JellyfinAdminError extends Error {
  constructor(
    message: string,
    public status?: number,
    /** Set when createUser left a Jellyfin account behind (policy write and rollback delete both failed). */
    public orphanedUserName?: string,
  ) {
    super(message);
    this.name = 'JellyfinAdminError';
  }
}

// MediaBrowser.Model/Dto/VirtualFolderInfo.cs
interface VirtualFolderInfo {
  Name: string;
  Locations?: string[];
  CollectionType?: string | null;
  ItemId?: string | null; // collection folder id, "N" format; missing if the folder isn't resolved yet
}

// MediaBrowser.Model/Users/UserPolicy.cs. Only the fields we touch are named; everything else is
// carried through untouched, because POST /Users/{id}/Policy overwrites every field.
interface UserPolicy {
  IsAdministrator: boolean;
  IsDisabled: boolean;
  EnableAllFolders: boolean;
  EnabledFolders: string[];
  EnableRemoteControlOfOtherUsers: boolean;
  EnableContentDeletion: boolean;
  EnableContentDeletionFromFolders: string[];
  InvalidLoginAttemptCount: number;
  AuthenticationProviderId: string;
  PasswordResetProviderId: string;
  [field: string]: unknown;
}

// MediaBrowser.Model/Dto/UserDto.cs
interface UserDto {
  Id: string;
  Name: string;
  Policy?: UserPolicy;
}

// Jellyfin's username rule. 10.9/10.10: ^[\w\ \-'._@]+$  10.11: also "+", and no leading/trailing spaces.
// We accept what every supported version accepts. .NET \w = letters, marks (Mn), digits (Nd), connectors (Pc).
const VALID_USERNAME = /^(?!\s)[\p{L}\p{Mn}\p{Nd}\p{Pc} \-'.@]+(?<!\s)$/u;
const GUID = /^[0-9a-f]{32}$/;

function apiKey(): string {
  const key = config.jellyfinAdminApiKey;
  if (!key) throw new JellyfinAdminError('Invites are not set up: JELLYFIN_ADMIN_API_KEY is missing.', 503);
  return key;
}

async function jf<T>(method: string, path: string, body?: unknown): Promise<T> {
  try {
    return await requestJson<T>('Jellyfin', `${config.jellyfinUrl}${path}`, {
      method,
      headers: { Authorization: `MediaBrowser Token="${apiKey()}"` },
      body,
    });
  } catch (err) {
    if (err instanceof JellyfinAdminError || err instanceof UpstreamError) throw err;
    // Network failure or timeout. Don't echo the error: keep it plain and key-free.
    throw new JellyfinAdminError("Couldn't reach Jellyfin.", 502);
  }
}

/** Maps errors that aren't the caller's fault to a plain 502. */
function upstreamFailure(err: unknown, what: string): JellyfinAdminError {
  if (err instanceof JellyfinAdminError) return err;
  if (err instanceof UpstreamError && (err.status === 401 || err.status === 403)) {
    return new JellyfinAdminError('Jellyfin refused the admin API key. Check JELLYFIN_ADMIN_API_KEY.', 502);
  }
  const status = err instanceof UpstreamError ? ` (Jellyfin said ${err.status})` : '';
  return new JellyfinAdminError(`Couldn't ${what}${status}.`, 502);
}

const sameName = (a: string, b: string) => a.toUpperCase() === b.toUpperCase() || a.toLowerCase() === b.toLowerCase();

/** All libraries on the server. GET /Library/VirtualFolders (admin only; 10.9+). */
export async function listLibraries(): Promise<JellyfinLibrary[]> {
  let folders: VirtualFolderInfo[];
  try {
    folders = await jf<VirtualFolderInfo[]>('GET', '/Library/VirtualFolders');
  } catch (err) {
    throw upstreamFailure(err, 'load the Jellyfin libraries');
  }
  return folders
    .filter((f) => f.ItemId)
    .map((f) => ({
      id: normalizeId(f.ItemId!),
      name: f.Name,
      ...(f.CollectionType ? { collectionType: f.CollectionType } : {}),
    }));
}

async function allUsers(): Promise<UserDto[]> {
  try {
    return await jf<UserDto[]>('GET', '/Users');
  } catch (err) {
    throw upstreamFailure(err, 'load the Jellyfin users');
  }
}

/** Case-insensitive, like Jellyfin's own check (OrdinalIgnoreCase). GET /Users includes hidden and disabled users. */
export async function userNameTaken(name: string): Promise<boolean> {
  const wanted = name.trim();
  return (await allUsers()).some((u) => sameName(u.Name, wanted));
}

async function getPolicy(userId: string): Promise<UserPolicy> {
  const user = await jf<UserDto>('GET', `/Users/${userId}`);
  if (!user.Policy || !user.Policy.AuthenticationProviderId) {
    // Posting a policy without the provider ids would fail validation or break the user's login.
    throw new JellyfinAdminError("Jellyfin didn't return the user's current settings.", 502);
  }
  return user.Policy;
}

/** POST /Users/{id}/Policy replaces the whole policy, so always send a full one read from GET /Users/{id}. */
async function postPolicy(userId: string, policy: UserPolicy): Promise<void> {
  await jf<void>('POST', `/Users/${userId}/Policy`, policy);
}

/**
 * Settings every invited user gets, set explicitly so they don't depend on the Jellyfin version's
 * defaults (UserEntityExtensions.AddDefaultPermissions on master; 10.9/10.10 not checked).
 * LoginAttemptsBeforeLockout is left as Jellyfin's default (-1: never lock out).
 */
const INVITED_USER_POLICY = {
  IsAdministrator: false,
  IsDisabled: false,
  EnableRemoteControlOfOtherUsers: false,
  EnableContentDeletion: false,
  EnableContentDeletionFromFolders: [] as string[],
  EnableLiveTvManagement: false,
  EnableSharedDeviceControl: false,
  EnablePublicSharing: false,
  EnableContentDownloading: true,
  EnableRemoteAccess: true,
  EnableCollectionManagement: false,
  EnableSubtitleManagement: false,
  EnableLyricManagement: false, // 10.9+
  MaxActiveSessions: 0,
};

/**
 * Creates a non-admin user who can see only `libraryIds`, with INVITED_USER_POLICY.
 * POST /Users/New, then GET /Users/{id} + POST /Users/{id}/Policy. If the policy step fails the new
 * user is deleted again (DELETE /Users/{id}) so no account with access to every library is left behind.
 */
export async function createUser(name: string, password: string, libraryIds: string[]): Promise<{ id: string }> {
  const username = name.trim();
  if (!VALID_USERNAME.test(username)) {
    throw new JellyfinAdminError(
      "Usernames can use letters, numbers, spaces and these symbols: - _ ' . @",
      400,
    );
  }
  if (!password) throw new JellyfinAdminError('Choose a password.', 400);

  const folders = [...new Set(libraryIds.map(normalizeId))];
  if (folders.length === 0) throw new JellyfinAdminError('Pick at least one library.', 400);
  if (!folders.every((id) => GUID.test(id))) throw new JellyfinAdminError('Unknown library id.', 400);
  const known = new Set((await listLibraries()).map((l) => l.id));
  if (!folders.every((id) => known.has(id))) {
    throw new JellyfinAdminError('One of the chosen libraries no longer exists in Jellyfin.', 400);
  }

  if (await userNameTaken(username)) throw new JellyfinAdminError('That username is already taken.', 409);

  let created: UserDto;
  try {
    created = await jf<UserDto>('POST', '/Users/New', { Name: username, Password: password });
  } catch (err) {
    // Jellyfin answers duplicate and invalid names with 400 and, outside development mode, only
    // "Error processing request." So work out which it was ourselves (the name may have just been taken).
    if (err instanceof UpstreamError && err.status === 400) {
      if (await userNameTaken(username).catch(() => false)) {
        throw new JellyfinAdminError('That username is already taken.', 409);
      }
      throw new JellyfinAdminError('Jellyfin rejected that username or password.', 400);
    }
    throw upstreamFailure(err, 'create the Jellyfin account');
  }
  const userId = normalizeId(created.Id);

  try {
    const policy = await getPolicy(userId);
    await postPolicy(userId, {
      ...policy,
      ...INVITED_USER_POLICY,
      EnableAllFolders: false,
      EnabledFolders: folders,
    });
  } catch (policyErr) {
    try {
      await jf<void>('DELETE', `/Users/${userId}`);
    } catch {
      throw new JellyfinAdminError(
        `Created the Jellyfin account "${username}" but couldn't limit its libraries or remove it. ` +
          'Delete or fix it in the Jellyfin dashboard.',
        502,
        username,
      );
    }
    throw upstreamFailure(policyErr, 'set up the new account, so it was removed again');
  }

  return { id: userId };
}

/**
 * Disables or re-enables a user. Changes only Policy.IsDisabled (read-modify-write), plus, when
 * re-enabling, InvalidLoginAttemptCount = 0: UpdatePolicyAsync stores the count as sent and only a
 * successful login resets it, so a formerly locked-out user would otherwise lock again on one typo.
 * Jellyfin signs a user out of every device when they're disabled, and refuses to disable an admin.
 */
export async function setUserDisabled(userId: string, disabled: boolean): Promise<void> {
  const id = normalizeId(userId);
  if (!GUID.test(id)) throw new JellyfinAdminError('Unknown user id.', 400);
  try {
    const policy = await getPolicy(id);
    if (policy.IsDisabled === disabled) return;
    await postPolicy(id, disabled ? { ...policy, IsDisabled: true } : { ...policy, IsDisabled: false, InvalidLoginAttemptCount: 0 });
  } catch (err) {
    if (err instanceof UpstreamError && err.status === 404) {
      throw new JellyfinAdminError('That Jellyfin user no longer exists.', 404);
    }
    if (err instanceof UpstreamError && err.status === 403 && disabled) {
      // UserController.UpdateUserPolicy: "Administrators cannot be disabled." / "at least one enabled user".
      // An API key is never refused for lack of rights, so a 403 here is one of those rules.
      throw new JellyfinAdminError("Jellyfin won't disable this account (admins can't be disabled).", 409);
    }
    throw upstreamFailure(err, disabled ? 'disable the Jellyfin account' : 'enable the Jellyfin account');
  }
}

// ---------------------------------------------------------------------------------------------------------
// Rescans for the librarian (beets rewrites tags in place: same path, new mtime).
//
// Why not just a library scan: a scan (or a path notification) re-reads a file whose mtime changed, but
// without ReplaceAllMetadata AudioFileProber only fills fields that are EMPTY. Title and year are updated;
// artists, album artists, album, genres and MusicBrainz ids that Jellyfin already has are kept
// (MediaBrowser.Providers/MediaInfo/AudioFileProber.cs FetchDataFromTags, 10.9.11 to 12.2). So for albums
// Jellyfin already knows, refreshAlbumTags queues a per-album refresh with replaceAllMetadata=true.
// Albums Jellyfin hasn't seen yet are read fresh on first scan, so a path notification is enough for them.

/** Absolute POSIX path, no NUL, trailing slashes removed ("/" stays "/"). */
function cleanPath(path: unknown): string {
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('\0')) {
    throw new JellyfinAdminError('Paths must be absolute, like /music/Artist/Album.', 400);
  }
  return path.replace(/\/+$/, '') || '/';
}

function cleanPaths(paths: unknown): string[] {
  if (!Array.isArray(paths) || paths.length === 0) throw new JellyfinAdminError('Give at least one path.', 400);
  return [...new Set(paths.map(cleanPath))];
}

const isUnder = (child: string, parent: string) => child === parent || child.startsWith(parent === '/' ? '/' : `${parent}/`);

/**
 * Starts a scan of every library. POST /Library/Refresh (10.9+; admin, which an API key is).
 * Jellyfin only queues its "Scan Media Library" task and answers 204 at once. If a scan is already
 * running it is cancelled and a new one started from the beginning (TaskManager.CancelIfRunningAndQueue),
 * so don't call this in a loop. The scan also removes artists that no longer have any songs.
 */
export async function refreshLibrary(): Promise<void> {
  try {
    await jf<void>('POST', '/Library/Refresh');
  } catch (err) {
    throw upstreamFailure(err, 'start a Jellyfin library scan');
  }
}

/**
 * Tells Jellyfin that files or folders changed, like its own file watcher would. POST /Library/Media/Updated
 * (10.9+; any signed-in caller). Paths must be as Jellyfin sees them (the librarian and Jellyfin both use /music).
 * Jellyfin waits LibraryMonitorDelay (default 60 s, restarted by further changes), then refreshes the nearest
 * item it knows for each path. Good for NEW albums (all tags are read on first sight). For albums Jellyfin
 * already has, it does NOT replace existing artist/album/genre/MusicBrainz values: use refreshAlbumTags.
 * Pending notifications are dropped if a full library scan starts before the delay ends (the scan covers them).
 */
export async function notifyPathsChanged(paths: string[]): Promise<void> {
  const clean = cleanPaths(paths);
  try {
    await jf<void>('POST', '/Library/Media/Updated', {
      Updates: clean.map((Path) => ({ Path, UpdateType: 'Modified' })),
    });
  } catch (err) {
    throw upstreamFailure(err, 'tell Jellyfin about the changed files');
  }
}

export interface AlbumRefreshResult {
  /** Albums Jellyfin knows, queued for a refresh that replaces their tag-derived metadata. */
  refreshed: { path: string; id: string }[];
  /** Folders with no matching album in Jellyfin; these were passed to notifyPathsChanged so they get added. */
  notFound: string[];
}

// MediaBrowser.Model/Dto/BaseItemDto.cs (only what we ask for). Path is the path after any network-path
// substitution, and is left out (null) for items without one.
interface ItemsResult {
  Items: { Id: string; Path?: string }[];
}

const REFRESH_QUERY = new URLSearchParams({
  metadataRefreshMode: 'FullRefresh',
  imageRefreshMode: 'Default', // fill missing art only; keep existing images
  replaceAllMetadata: 'true',
  replaceAllImages: 'false',
}).toString();

/**
 * Makes Jellyfin re-read the tags of whole albums after beets rewrote them in place.
 * `albumDirs` are album folders as Jellyfin sees them (e.g. /music/Artist/Album). A folder matches an album
 * whose path is that folder or a folder inside it (an artist folder matches all its albums), or the album a
 * disc subfolder (one level down) belongs to.
 *
 * 1. GET /Items?Recursive=true&IncludeItemTypes=MusicAlbum&Fields=Path (API key: all libraries)
 * 2. POST /Items/{albumId}/Refresh?metadataRefreshMode=FullRefresh&imageRefreshMode=Default
 *    &replaceAllMetadata=true&replaceAllImages=false for each match (queued, 204; refreshes the songs too).
 *    Same as "Refresh metadata > Replace all metadata" in the dashboard, minus replacing images. It also
 *    re-asks the online metadata providers about the album, and replaces fields that were edited by hand
 *    in Jellyfin unless they are locked.
 * 3. POST /Library/Media/Updated for folders with no album yet.
 * Needs Jellyfin 10.9+.
 */
export async function refreshAlbumTags(albumDirs: string[]): Promise<AlbumRefreshResult> {
  const dirs = cleanPaths(albumDirs);
  let albums: { id: string; path: string }[];
  try {
    const query = new URLSearchParams({
      Recursive: 'true',
      IncludeItemTypes: 'MusicAlbum',
      Fields: 'Path',
      EnableImages: 'false',
      EnableUserData: 'false',
      EnableTotalRecordCount: 'false',
    });
    const res = await jf<ItemsResult>('GET', `/Items?${query}`);
    albums = (res?.Items ?? [])
      .filter((i) => typeof i.Path === 'string' && i.Path.startsWith('/'))
      .map((i) => ({ id: normalizeId(i.Id), path: i.Path!.replace(/\/+$/, '') || '/' }));
  } catch (err) {
    throw upstreamFailure(err, 'look up the albums in Jellyfin');
  }

  const refreshed: AlbumRefreshResult['refreshed'] = [];
  const queued = new Set<string>();
  const notFound: string[] = [];
  for (const dir of dirs) {
    // Albums at or below the folder, or the album a disc subfolder belongs to (one level up only:
    // an album sitting higher up, like loose files in the music folder itself, would match everything).
    const parent = dir.slice(0, dir.lastIndexOf('/')) || '/';
    const matches = albums.filter((a) => isUnder(a.path, dir) || a.path === parent);
    let any = false;
    for (const album of matches) {
      if (queued.has(album.id)) {
        any = true;
        continue;
      }
      try {
        await jf<void>('POST', `/Items/${album.id}/Refresh?${REFRESH_QUERY}`);
        queued.add(album.id);
        refreshed.push({ path: album.path, id: album.id });
        any = true;
      } catch (err) {
        // Deleted between the lookup and now: treat like an album Jellyfin doesn't know.
        if (err instanceof UpstreamError && err.status === 404) continue;
        throw upstreamFailure(err, 'ask Jellyfin to re-read the album tags');
      }
    }
    if (!any) notFound.push(dir);
  }

  if (notFound.length > 0) await notifyPathsChanged(notFound);
  return { refreshed, notFound };
}
