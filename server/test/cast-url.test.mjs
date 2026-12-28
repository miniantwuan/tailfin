// JELLYFIN_CAST_URL: where Cast devices (TVs) reach Jellyfin, and its default (config.ts castUrl).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

/** config.jellyfinCastUrl for these environment variables (config.ts reads them once, at import). */
function castUrlFor(env) {
  const out = execFileSync(
    process.execPath,
    ['--import', 'tsx', '-e', "import('./src/config.ts').then((m) => console.log(JSON.stringify(m.config.jellyfinCastUrl ?? null)))"],
    { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  );
  return JSON.parse(out.trim().split('\n').pop());
}

test('cast address: JELLYFIN_CAST_URL wins, trailing slash trimmed, http allowed', () => {
  assert.equal(castUrlFor({ JELLYFIN_URL: 'http://jellyfin:8096', JELLYFIN_CAST_URL: 'http://192.168.1.10:8096/' }), 'http://192.168.1.10:8096');
  assert.equal(castUrlFor({ JELLYFIN_URL: 'http://192.168.1.10:8096', JELLYFIN_CAST_URL: 'https://jf.home.example/jellyfin' }), 'https://jf.home.example/jellyfin');
});

test('cast address: defaults to JELLYFIN_URL when a TV could reach it', () => {
  assert.equal(castUrlFor({ JELLYFIN_URL: 'http://192.168.1.10:8096/' }), 'http://192.168.1.10:8096');
  assert.equal(castUrlFor({ JELLYFIN_URL: 'http://media.lan:8096' }), 'http://media.lan:8096');
});

test('cast address: none for loopback, Docker names or a bad value', () => {
  for (const url of ['http://localhost:8096', 'http://127.0.0.1:8096', 'http://[::1]:8096', 'http://jellyfin:8096']) {
    assert.equal(castUrlFor({ JELLYFIN_URL: url }), null, url);
  }
  assert.equal(castUrlFor({ JELLYFIN_URL: 'http://192.168.1.10:8096', JELLYFIN_CAST_URL: '192.168.1.10:8096' }), null);
});
