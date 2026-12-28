#!/usr/bin/env node
// Sets the one version number the app and the server share (docs/cards/f4-version-numbers.md).
// Usage: node tools/set-version.mjs 0.9.1     (from the repository root; no argument prints the current number)
// Writes app/package.json and server/package.json and their lock files. The app config reads the app's
// number (app/app.config.js) and the server reads its own (server/src/version.ts). iOS build numbers and
// Android version codes are counted separately, per build.
import { readFileSync, writeFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const read = (path) => JSON.parse(readFileSync(new URL(path, root), 'utf8'));
const want = process.argv[2];

if (!want) {
  console.log(`app ${read('app/package.json').version}, server ${read('server/package.json').version}`);
  process.exit(0);
}
if (!/^\d+\.\d+\.\d+$/.test(want)) {
  console.error('Give the version as three numbers, for example 0.9.1');
  process.exit(1);
}

for (const dir of ['app', 'server']) {
  for (const file of ['package.json', 'package-lock.json']) {
    const url = new URL(`${dir}/${file}`, root);
    const text = readFileSync(url, 'utf8');
    const json = JSON.parse(text);
    json.version = want;
    if (json.packages?.['']) json.packages[''].version = want;
    writeFileSync(url, JSON.stringify(json, null, 2) + (text.endsWith('\n') ? '\n' : ''));
  }
}
console.log(`Version is now ${want} for the app and the server.`);
