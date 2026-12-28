// One version number for the app and the server (docs/cards/f4-version-numbers.md).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));

test('the app and the server carry the same version number, in package.json and the lock files', () => {
  const server = read('../package.json').version;
  assert.match(server, /^\d+\.\d+\.\d+$/);
  assert.equal(read('../../app/package.json').version, server);
  for (const lock of ['../package-lock.json', '../../app/package-lock.json']) {
    assert.equal(read(lock).version, server, lock);
    assert.equal(read(lock).packages[''].version, server, lock);
  }
});

test('the server reads its version from package.json', () => {
  const out = execFileSync(process.execPath, ['--import', 'tsx', '-e', "import('./src/version.ts').then((m) => console.log(JSON.stringify([m.serverVersion, m.serverVersionLabel])))"], {
    cwd: new URL('..', import.meta.url),
    encoding: 'utf8',
  });
  const [version, label] = JSON.parse(out.trim().split('\n').pop());
  assert.equal(version, read('../package.json').version);
  assert.ok(label.startsWith(version));
});
