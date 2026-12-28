# Local Expo module (app/modules/twuanflix-files). Found by expo-modules-autolinking through its default
# nativeModulesDir "./modules"; the pod name is also the Swift module name. The disk-space privacy reason
# (NSPrivacyAccessedAPICategoryDiskSpace) is declared at app level in app.config.js (ios.privacyManifests).
Pod::Spec.new do |s|
  s.name           = 'TwuanflixFiles'
  s.version        = '1.0.0'
  s.summary        = 'Twuanflix download helpers: backup exclusion and free space'
  s.description    = 'Twuanflix download helpers: backup exclusion and free space'
  s.license        = 'UNLICENSED'
  s.author         = 'Twuanflix'
  s.homepage       = 'https://docs.expo.dev/modules/'
  s.platforms      = {
    :ios => '16.4'
  }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  # Swift/Objective-C compatibility
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES'
  }

  s.source_files = '**/*.{h,m,mm,swift}'
end
