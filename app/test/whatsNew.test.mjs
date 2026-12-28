// Unit tests for "What's new" after an update (src/lib/whatsNew.ts, roadmap 1.7).
// Run: cd app && npm test
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { WHATS_NEW, notesFor, whatsNewPlan } from '../src/lib/whatsNew.ts';

const current = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

test('a fresh install never shows it on first launch, and remembers the version', () => {
  assert.equal(whatsNewPlan(null, current, false), 'remember');
});

test('an update shows it once', () => {
  assert.equal(whatsNewPlan('0.1.0', current, true), 'show');
  assert.equal(whatsNewPlan('0.1.0', current, false), 'show');
  // Once shown the version is saved, so the next launch does nothing.
  assert.equal(whatsNewPlan(current, current, true), 'nothing');
});

test('an update from a build older than this feature shows it (someone is already signed in)', () => {
  assert.equal(whatsNewPlan(null, current, true), 'show');
});

test('a version with no notes shows nothing and is remembered', () => {
  assert.equal(notesFor('99.0.0'), null);
  assert.equal(whatsNewPlan(current, '99.0.0', true), 'remember');
});

test('notes are short: at most five lines of at most 120 characters, no exclamation marks', () => {
  for (const [version, lines] of Object.entries(WHATS_NEW)) {
    assert.match(version, /^\d+\.\d+\.\d+$/);
    assert.ok(lines.length >= 1 && lines.length <= 5, version);
    for (const line of lines) {
      assert.ok(!line.includes('!'), line);
      assert.ok(line.length <= 120, line);
    }
  }
});
