// Test-only: runs one jellyfinAdmin.ts function and prints the outcome as JSON.
// Usage: node --import tsx test/jellyfin-admin-driver.mjs <fn> '<json args array>'
import * as admin from '../src/jellyfinAdmin.ts';

const [fn, args = '[]'] = process.argv.slice(2);
try {
  const result = await admin[fn](...JSON.parse(args));
  process.stdout.write(JSON.stringify({ ok: true, result: result ?? null }));
} catch (err) {
  process.stdout.write(JSON.stringify({
    ok: false, name: err.name, message: err.message, status: err.status,
    isAdminError: err instanceof admin.JellyfinAdminError, orphanedUserName: err.orphanedUserName,
  }));
}
