// Twuanflix app config. One project, two builds (docs/TV-APP.md, option (a)):
//   - phone (default): must resolve exactly as the old app.json did. Check with
//     `npx expo config --type prebuild --json` before and after any change here.
//   - Android TV: EXPO_TV=1 (EAS profiles preview_tv / production_tv).
// Native config lives here and in config plugins only; never edit ios/ or android/.

// Same rule as @react-native-tvos/config-tv and react-native.config.js.
const IS_TV = /^(1|true)$/i.test(process.env.EXPO_TV ?? '');

// The name, link scheme and store ids live in brand.json (also read by src/lib/brand.ts),
// so the rename changes one file. Changing a store id makes a different app in the stores and on phones.
const brand = require('./brand.json');

// One version number for the app and the server (docs/cards/f4-version-numbers.md): it lives in
// package.json here and in server/package.json. Change both with `node tools/set-version.mjs <x.y.z>`.
const VERSION = require('./package.json').version;

// The commit this build was made from, shown in Settings next to the version. Expo's cloud builds give it
// in EAS_BUILD_GIT_COMMIT_HASH; a local build asks git. Left out when neither is there.
function buildCommit() {
  const fromEas = process.env.EAS_BUILD_GIT_COMMIT_HASH;
  if (fromEas) return fromEas.slice(0, 7);
  try {
    return require('child_process').execSync('git rev-parse --short=7 HEAD', { cwd: __dirname, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || undefined;
  } catch {
    return undefined;
  }
}
const COMMIT = buildCommit();

// Local Android builds (docs/STATUS.md, "Local Android builds") have no Expo build counter, so they pass
// the number themselves: ANDROID_VERSION_CODE=12. Expo's cloud builds ignore it and keep their own count.
const VERSION_CODE = /^[1-9]\d*$/.test(process.env.ANDROID_VERSION_CODE ?? '') ? Number(process.env.ANDROID_VERSION_CODE) : undefined;

// The Google Cast app ID (brand.json, or EXPO_PUBLIC_CAST_APP_ID on the build command; same rule as
// src/lib/brand.ts). None: Google's Default Media Receiver, and the config is exactly as it was before.
const castId = (process.env.EXPO_PUBLIC_CAST_APP_ID ?? brand.castAppId ?? '').trim().toUpperCase();
const CAST_APP_ID = /^[0-9A-F]{8}$/.test(castId) ? castId : undefined;

const phone = {
  expo: {
    name: brand.name,
    slug: brand.slug,
    scheme: brand.scheme,
    version: VERSION,
    orientation: 'default',
    icon: './assets/icon.png',
    userInterfaceStyle: 'dark',
    backgroundColor: '#0B0B0F',
    ios: {
      supportsTablet: true,
      bundleIdentifier: brand.iosBundleId,
      infoPlist: {
        NSAppTransportSecurity: {
          NSAllowsArbitraryLoads: true,
        },
        ITSAppUsesNonExemptEncryption: false,
        NSLocalNetworkUsageDescription: `${brand.name} uses your local network to find Chromecast devices and TVs to play on.`,
      },
      privacyManifests: {
        NSPrivacyAccessedAPITypes: [
          {
            NSPrivacyAccessedAPIType: 'NSPrivacyAccessedAPICategoryDiskSpace',
            NSPrivacyAccessedAPITypeReasons: ['E174.1', '85F4.1'],
          },
        ],
      },
    },
    android: {
      package: brand.androidPackage,
      ...(VERSION_CODE ? { versionCode: VERSION_CODE } : {}),
      adaptiveIcon: {
        backgroundColor: '#0B0B0F',
        foregroundImage: './assets/android-icon-foreground.png',
        backgroundImage: './assets/android-icon-background.png',
        monochromeImage: './assets/android-icon-monochrome.png',
      },
      predictiveBackGestureEnabled: false,
      permissions: ['android.permission.POST_NOTIFICATIONS'],
      // The photo picker's camera code isn't used; its plugin can't block CAMERA once iOS has a camera text.
      // SYSTEM_ALERT_WINDOW comes from Expo's Android template (the developer menu's overlay); the app never
      // draws over other apps, and stores ask why an app wants it.
      blockedPermissions: ['android.permission.CAMERA', 'android.permission.SYSTEM_ALERT_WINDOW'],
    },
    plugins: [
      'expo-router',
      'expo-secure-store',
      [
        'expo-audio',
        {
          enableBackgroundPlayback: true,
          microphonePermission: false,
          recordAudioAndroid: false,
        },
      ],
      [
        'expo-build-properties',
        {
          android: {
            usesCleartextTraffic: true,
          },
        },
      ],
      'expo-video',
      [
        'react-native-google-cast',
        {
          iosStartDiscoveryAfterFirstTapOnCastButton: true,
          androidPlayServicesCastFrameworkVersion: '22.3.1',
          // With our own app ID a cast may open the receiver's Android TV app (Cast Connect; the option comes
          // from patches/react-native-google-cast). The video player decides per cast (launch credentials).
          ...(CAST_APP_ID ? { receiverAppId: CAST_APP_ID, androidReceiverCompatible: true } : {}),
        },
      ],
      '@kesha-antonov/react-native-background-downloader',
      // Send feedback: attach a screenshot from the photo library (system picker; no camera, no microphone).
      // The plugin is listed so camera and microphone stay off: without it the library's Android manifest
      // keeps CAMERA (which would also make Play hide the app from phones and TVs without a camera).
      [
        'expo-image-picker',
        {
          photosPermission: 'Lets you attach a screenshot when you send feedback.',
          // iOS: the picker's binary references the camera, and App Store Connect can reject a build without
          // this text (ITMS-90683). Nothing ever asks for the camera, so nobody sees it.
          cameraPermission: `${brand.name} doesn't use the camera. Feedback screenshots come from your photo library.`,
          microphonePermission: false,
        },
      ],
    ],
    experiments: {
      typedRoutes: false,
    },
    extra: {
      ...(COMMIT ? { commit: COMMIT } : {}),
      eas: {
        projectId: '',
      },
    },
  },
};

const pluginName = (p) => (Array.isArray(p) ? p[0] : p);

// The screen Android shows while the app starts. Expo's template leaves it white unless a splash screen is
// configured, which flashed white on the TV before the dark library appeared (owner, 2026-12-19). Use the
// app's background colour instead.
// The start screen's theme draws the template's placeholder picture, which is solid white, so the theme is
// pointed at the colour as well (Android 12 and later take their start screen's colour from it too).
const { withAndroidColors, withAndroidManifest, withAndroidStyles, AndroidConfig } = require('expo/config-plugins');
const withDarkStartScreen = (config) => {
  config = withAndroidColors(config, (c) => {
    c.modResults = AndroidConfig.Colors.assignColorValue(c.modResults, { name: 'splashscreen_background', value: config.backgroundColor });
    return c;
  });
  return withAndroidStyles(config, (c) => {
    const parent = { name: 'Theme.App.SplashScreen', parent: 'AppTheme' };
    c.modResults = AndroidConfig.Styles.assignStylesValue(c.modResults, { add: true, parent, name: 'android:windowBackground', value: '@color/splashscreen_background' });
    return c;
  });
};

// Alert boxes ("Couldn't play this", "Sign out?") came up white with teal buttons on a phone in light mode:
// the app is always dark, but the box follows the phone's setting until the screen is rebuilt (seen in the
// emulator, 2026-12-25). Point the app's alert theme at the dark one, for the phone and the TV.
const withDarkAlerts = (config) =>
  withAndroidStyles(config, (c) => {
    const parent = AndroidConfig.Styles.getAppThemeGroup();
    // The whole app theme is the dark one, not the one that follows the phone: an alert's title is drawn
    // with the app theme's text colour, and it stayed dark on the dark box in light mode (emulator, build 7).
    const appTheme = (c.modResults.resources.style ?? []).find((s) => s.$.name === parent.name);
    if (appTheme) appTheme.$.parent = 'Theme.AppCompat.NoActionBar';
    for (const name of ['alertDialogTheme', 'android:alertDialogTheme']) {
      c.modResults = AndroidConfig.Styles.assignStylesValue(c.modResults, { add: true, parent, name, value: '@style/Theme.AppCompat.Dialog.Alert' });
    }
    return c;
  });
// Changing the phone's font size or display size while the app was open made Android rebuild the app's
// screen; the app came back on Home and tapping Settings in the menu then closed it ("The imperative router
// is unavailable before the first render has finished"; emulator, build 10). The app now keeps its screen
// through those changes, as it already does for rotation and dark mode, and React Native picks up the new
// sizes itself.
const withSteadyScreen = (config) =>
  withAndroidManifest(config, (c) => {
    const main = AndroidConfig.Manifest.getMainActivityOrThrow(c.modResults);
    const now = (main.$['android:configChanges'] ?? '').split('|').filter(Boolean);
    main.$['android:configChanges'] = [...new Set([...now, 'fontScale', 'density'])].join('|');
    return c;
  });

// The phone's start screen was white for a moment too (emulator, build 8), so both get the dark one.
phone.expo.plugins.push(withDarkStartScreen, withDarkAlerts, withSteadyScreen);

// Cast Connect on the TV (docs/DECISIONS.md 2026-12-25): with a Cast app ID, a cast from the phone's video
// player opens this app instead of a web receiver. Turns on the real half of modules/tailfin-cast-receiver
// (a Gradle property its build.gradle reads; without it the module is an empty stub) and adds what Google's
// Android TV receiver guide asks of the manifest. Only ever added to the TV build, and only with an ID.
const { withGradleProperties } = require('expo/config-plugins');
const CAST_RECEIVER_PROVIDER = 'expo.modules.tailfincastreceiver.TailfinReceiverOptionsProvider';
const withCastReceiver = (config) => {
  config = withGradleProperties(config, (c) => {
    c.modResults = c.modResults.filter((p) => !(p.type === 'property' && p.key === 'tailfin.castReceiver'));
    c.modResults.push({ type: 'property', key: 'tailfin.castReceiver', value: 'true' });
    return c;
  });
  return withAndroidManifest(config, (c) => {
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(c.modResults);
    AndroidConfig.Manifest.addMetaDataItemToMainApplication(app, 'com.google.android.gms.cast.tv.RECEIVER_OPTIONS_PROVIDER_CLASS_NAME', CAST_RECEIVER_PROVIDER);
    const main = AndroidConfig.Manifest.getMainActivityOrThrow(c.modResults);
    const filters = (main['intent-filter'] ??= []);
    for (const action of ['com.google.android.gms.cast.tv.action.LAUNCH', 'com.google.android.gms.cast.tv.action.LOAD']) {
      if (filters.some((f) => (f.action ?? []).some((x) => x.$['android:name'] === action))) continue;
      filters.push({ action: [{ $: { 'android:name': action } }], category: [{ $: { 'android:name': 'android.intent.category.DEFAULT' } }] });
    }
    return c;
  });
};

// Android TV build (Shield / Google TV). Same package name as the phone, as
// Google recommends; EAS remote version codes keep the two builds apart.
function tv(config) {
  const expo = config.expo;
  return {
    expo: {
      ...expo,
      plugins: [
        // The TV's own routes (src/tv/app), so the phone's root layout (Cast bridge,
        // portrait lock, downloads) never loads on the TV. Read by Expo CLI and Babel
        // as extra.router.root.
        ['expo-router', { root: 'src/tv/app' }],
        // No Cast sender on the TV: its plugin would still add the Cast options
        // provider to the manifest. Native linking is off in react-native.config.js.
        ...expo.plugins.filter((p) => pluginName(p) !== 'react-native-google-cast' && pluginName(p) !== 'expo-router'),
        [
          '@react-native-tvos/config-tv',
          {
            isTV: true,
            // Placeholder art (320x180 with the app name). Replace before Play.
            androidTVBanner: './assets/tv/banner.png',
          },
        ],
        ...(CAST_APP_ID ? [withCastReceiver] : []),
      ],
    },
  };
}

module.exports = IS_TV ? tv(phone) : phone;
