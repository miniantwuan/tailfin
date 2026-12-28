// Error reports.
//
// Catches errors in the app's own code (crashes, screens that fail to draw, background tasks
// that fail) and sends them to the Twuanflix server, which files them as GitHub issues with
// personal details removed. The last one is also kept on the phone and shown under
// Settings > Last problem. A crash that closes the app is sent the next time it opens.
//
// Crashes deep inside Android or iOS close the app before any of this runs; those need a
// native crash reporter (see STATUS.md).
import * as Application from 'expo-application';
import { Platform } from 'react-native';
import { create } from 'zustand';
import { useSession } from './session';
import { loadJson, randomId, saveJson } from './storage';

export type ErrorKind = 'error' | 'promise' | 'render';

export interface CrashReport {
  message: string;
  stack: string;
  at: string; // ISO time
  build: string;
  fatal: boolean;
  kind?: ErrorKind;
  screen?: string;
  /** True once the Twuanflix server has received it. */
  sent?: boolean;
}

const KEY = 'twuanflix.lastCrash';
// Separate from the id Jellyfin sees, so reports can't be tied to a Jellyfin device.
const REPORT_ID_KEY = 'twuanflix.reportDeviceId';

export const useCrashLog = create<{ last: CrashReport | null }>(() => ({ last: null }));

declare const ErrorUtils: {
  getGlobalHandler(): (error: unknown, isFatal?: boolean) => void;
  setGlobalHandler(handler: (error: unknown, isFatal?: boolean) => void): void;
};
type Hermes = { enablePromiseRejectionTracker?: (opts: { allRejections: boolean; onUnhandled: (id: number, error: unknown) => void }) => void };

let screen: string | undefined;
/** Called by the root layout on every navigation, so reports say where it happened. */
export function setCurrentScreen(path: string) {
  screen = path;
}

let reportId: string | null = null;
async function getReportId() {
  if (reportId) return reportId;
  reportId = (await loadJson<string>(REPORT_ID_KEY)) ?? randomId();
  await saveJson(REPORT_ID_KEY, reportId).catch(() => undefined);
  return reportId;
}

function toReport(error: unknown, kind: ErrorKind, fatal: boolean): CrashReport {
  const err = error instanceof Error ? error : new Error(typeof error === 'string' ? error : JSON.stringify(error) ?? String(error));
  return {
    message: (err.message || err.name || 'Unknown error').slice(0, 300),
    // Secure storage holds about 2 KB per item, so keep the top of the stack only.
    stack: (err.stack ?? '').split('\n').slice(0, 12).join('\n').slice(0, 1200),
    at: new Date().toISOString(),
    build: `${Application.nativeApplicationVersion ?? '?'} (${Application.nativeBuildVersion ?? '?'})`,
    fatal,
    kind,
    screen,
    sent: false,
  };
}

/** Send to the Twuanflix server. Resolves true if it got there. Never throws. */
async function send(report: CrashReport): Promise<boolean> {
  const session = useSession.getState().session;
  if (!session?.twuanflixUrl) return false;
  try {
    const [version, build] = [Application.nativeApplicationVersion ?? undefined, Application.nativeBuildVersion ?? undefined];
    const res = await fetch(`${session.twuanflixUrl}/api/reports`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: report.message,
        stack: report.stack,
        kind: report.kind ?? 'error',
        fatal: report.fatal,
        screen: report.screen,
        version,
        build,
        platform: Platform.OS,
        osVersion: String(Platform.Version),
        deviceId: await getReportId(),
        at: report.at,
      }),
      signal: AbortSignal.timeout?.(10_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function remember(report: CrashReport) {
  useCrashLog.setState({ last: report });
  await saveJson(KEY, report).catch(() => undefined);
}

/** Record and send an error. Used by the global handlers and the screen error boundary. */
export async function reportError(error: unknown, kind: ErrorKind = 'error', fatal = false) {
  const report = toReport(error, kind, fatal);
  await remember(report);
  if (await send(report)) await remember({ ...report, sent: true });
}

let installed = false;

export function installCrashLog() {
  if (installed || typeof ErrorUtils === 'undefined') return;
  installed = true;

  // Load the last problem, and send it if the app closed before it could.
  loadJson<CrashReport>(KEY).then((last) => {
    useCrashLog.setState({ last });
    if (!last || last.sent) return;
    const trySend = async () => {
      if (await send(last)) await remember({ ...last, sent: true });
    };
    if (useSession.getState().ready) trySend();
    else {
      const unsub = useSession.subscribe((s) => {
        if (!s.ready) return;
        unsub();
        trySend();
      });
    }
  });

  const previous = ErrorUtils.getGlobalHandler();
  ErrorUtils.setGlobalHandler((error, isFatal) => {
    const report = toReport(error, 'error', Boolean(isFatal));
    // Save first (the app may be about to close), then try to send, but never hang on either.
    const work = remember(report).then(() => send(report).then((ok) => (ok ? remember({ ...report, sent: true }) : undefined)));
    const timeout = new Promise((r) => setTimeout(r, isFatal ? 1500 : 0));
    Promise.race([work, timeout]).then(() => previous(error, isFatal));
  });

  // Promises that fail with nobody handling them (React Native only tracks these in development).
  if (!__DEV__) {
    // Only the Hermes engine on phones has this; read it from globalThis so other engines don't throw.
    (globalThis as { HermesInternal?: Hermes }).HermesInternal?.enablePromiseRejectionTracker?.({
      allRejections: true,
      onUnhandled: (_id, error) => {
        reportError(error, 'promise');
      },
    });
  }
}

export async function clearCrashLog() {
  useCrashLog.setState({ last: null });
  await saveJson(KEY, null).catch(() => undefined);
}
