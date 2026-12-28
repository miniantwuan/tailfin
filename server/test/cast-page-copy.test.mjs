// The public site serves a plain copy of the Cast receiver page (docs/cast/receiver/index.html), so a
// published Cast application does not depend on anyone's own server. The copy must match the page the
// server makes. To refresh it after changing routes/cast.ts: npm run build, then
//   node -e "import('./dist/routes/cast.js').then(m=>require('fs').writeFileSync('../docs/cast/receiver/index.html',m.castReceiverPage()))"
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { castReceiverPage } from '../dist/routes/cast.js';

test('the public copy of the Cast receiver page matches the server page', () => {
  const copy = readFileSync(fileURLToPath(new URL('../../docs/cast/receiver/index.html', import.meta.url)), 'utf8');
  assert.equal(copy, castReceiverPage());
});
