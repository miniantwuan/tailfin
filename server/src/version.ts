// The server's version and the commit it runs from. The number lives in server/package.json and is the
// same as the app's (app/package.json): change both with `node tools/set-version.mjs <x.y.z>`.
import { existsSync, readFileSync } from 'node:fs';

function packageVersion(): string | undefined {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  } catch {
    return undefined;
  }
}

/** The commit the server was started from, when it runs from a git checkout (not in Docker). */
function commit(): string | undefined {
  try {
    const git = new URL('../../.git/', import.meta.url);
    if (!existsSync(git)) return undefined;
    const head = readFileSync(new URL('HEAD', git), 'utf8').trim();
    const ref = head.match(/^ref: (.+)$/)?.[1];
    if (!ref) return /^[0-9a-f]{40}$/.test(head) ? head.slice(0, 7) : undefined;
    const file = new URL(ref, git);
    if (existsSync(file)) return readFileSync(file, 'utf8').trim().slice(0, 7);
    const packed = readFileSync(new URL('packed-refs', git), 'utf8').split('\n').find((l) => l.endsWith(' ' + ref));
    return packed?.slice(0, 7);
  } catch {
    return undefined;
  }
}

export const serverVersion = packageVersion();
export const serverCommit = commit();

/** "0.9.0 (abc1234)" for reports and logs; "?" when the number can't be read. */
export const serverVersionLabel = `${serverVersion ?? '?'}${serverCommit ? ` (${serverCommit})` : ''}`;
