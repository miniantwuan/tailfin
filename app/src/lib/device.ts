// What a report says about the device it came from: model, system and app version. Its own file so the
// TV app can use it without the phone's photo picker (lib/feedback.ts).
import * as Application from 'expo-application';
import * as Device from 'expo-device';
import { Platform } from 'react-native';
import { CLIENT_VERSION } from './jellyfin';

export interface DeviceDetails {
  model?: string;
  os?: string;
  osVersion?: string;
  appVersion?: string;
  build?: string;
}

export function deviceDetails(): DeviceDetails {
  // expo-device for the model name ("iPhone 15 Pro", "Pixel 8"): React Native's Platform.constants has
  // no model on iOS.
  const androidModel = Platform.OS === 'android' ? (Platform.constants as { Model?: string }).Model : undefined;
  return {
    model: Device.modelName ?? androidModel ?? undefined,
    os: Platform.OS,
    osVersion: Device.osVersion ?? String(Platform.Version),
    appVersion: Application.nativeApplicationVersion ?? CLIENT_VERSION,
    build: Application.nativeBuildVersion ?? undefined,
  };
}
