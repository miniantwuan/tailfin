// The address built into the app, so family only type a username and password. The owner's build sets it
// to their one shared address (Jellyfin there, the Twuanflix server under /twuanflix; see lib/address.ts).
// "Use a different server" on the login screen still allows any other address. Set to '' for a build with
// no built-in server (the address field then shows from the start). The value comes from the build
// (EXPO_PUBLIC_BUILT_IN_SERVER, see lib/brand.ts), so store builds carry no address.
import { BUILT_IN_SERVER } from './brand';

export const DEFAULT_SERVER: string = BUILT_IN_SERVER;
