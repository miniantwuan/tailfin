// Web preview only: react-native-web's Alert does nothing, so the capture script can't see or answer one.
// This notes each Alert with its buttons (globalThis.__alertLog) and lets the script press one
// (globalThis.__pressAlert("Start over")). Phones never run it.
import { Alert, Platform, type AlertButton } from 'react-native';

if (Platform.OS === 'web' && typeof window !== 'undefined') {
  const log: { title: string; message?: string; buttons: string[] }[] = [];
  let last: AlertButton[] = [];
  const g = globalThis as { __alertLog?: typeof log; __pressAlert?: (text: string) => boolean };
  g.__alertLog = log;
  g.__pressAlert = (text) => {
    const b = last.find((x) => x.text === text);
    b?.onPress?.();
    return Boolean(b);
  };
  const original = Alert.alert.bind(Alert);
  Alert.alert = (title, message, buttons, ...rest) => {
    last = buttons ?? [];
    log.push({ title: title ?? '', message: message ?? undefined, buttons: (buttons ?? [{ text: 'OK' }]).map((b) => b.text ?? '') });
    return original(title, message, buttons, ...rest);
  };
}
