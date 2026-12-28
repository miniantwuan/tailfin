// The app's name, from app/brand.json: the one place the rename changes it (docs/STATUS.md, "Launch
// list"). app.config.js reads the same file for the name under the icon, the link scheme and the store ids.
import brand from '../../brand.json';

/** The name people see, in every message and title. */
export const APP_NAME: string = brand.name;
/** Where the privacy policy is published (docs/PRIVACY.md on the project's GitHub Pages site). */
export const PRIVACY_URL: string = brand.privacyUrl;
/**
 * The app's Google Cast app ID (eight characters, from Google's Cast SDK Developer Console), or '' to use
 * Google's Default Media Receiver. With one, a Chromecast shows our own receiver page
 * (server/src/routes/cast.ts) and a TV with the TV app installed can open that instead (docs/TV-APP.md §9).
 * Not a secret. EXPO_PUBLIC_CAST_APP_ID on the build command overrides brand.json, for trying an ID out;
 * app.config.js applies the same rule to the native setup, so the two can't disagree.
 */
const castId = (process.env.EXPO_PUBLIC_CAST_APP_ID ?? brand.castAppId ?? '').trim().toUpperCase();
export const CAST_APP_ID: string = /^[0-9A-F]{8}$/.test(castId) ? castId : '';
// The built-in server is given when the app is built, as EXPO_PUBLIC_BUILT_IN_SERVER (Expo writes the value
// into the app). eas.json sets it for the owner's family builds (the "development", "preview" and "family"
// profiles) and leaves it out of the store builds ("production"), so no address ships to strangers. For a
// local build, set it on the build command or in app/.env.local. Without it, or with "none", there is no
// built-in server and the sign-in screen asks for an address.
const builtIn = (process.env.EXPO_PUBLIC_BUILT_IN_SERVER ?? '').trim();
/** The address built into the sign-in screen; '' for a build with none (see lib/servers.ts). */
export const BUILT_IN_SERVER: string = builtIn.toLowerCase() === 'none' ? '' : builtIn;
