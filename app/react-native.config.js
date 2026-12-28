// React Native autolinking overrides.
// Android TV build (EXPO_TV=1, docs/TV-APP.md): the Google Cast sender is not
// linked, since the TV is a Cast receiver, not a sender. Its config plugin is
// removed in app.config.js too. TV screens must never import lib/cast.
// Phone builds: no overrides; everything links as before.
const IS_TV = /^(1|true)$/i.test(process.env.EXPO_TV ?? '');

module.exports = {
  dependencies: IS_TV
    ? {
        'react-native-google-cast': {
          platforms: { android: null, ios: null },
        },
      }
    : {},
};
