// The board card goes into the intake column: "## New" on the seven-column board (docs/WORKFLOW.md),
// else "## Ideas" on the older five-column one. Runs addCard through tsx, like the server does.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

function addCard(board, card) {
  const script = `import { addCard } from './src/routes/feedback.ts'; process.stdout.write(JSON.stringify(addCard(${JSON.stringify(board)}, ${JSON.stringify(card)})));`;
  return JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { encoding: 'utf8', env: { ...process.env, JELLYFIN_URL: 'http://127.0.0.1:1', LOG_LEVEL: 'silent' } }));
}

const card = '- [ ] [idea] Test #feedback #idea ([#1](https://example.com/1))';

test('a card goes at the end of "## New" when the board has it', () => {
  const board = ['---', 'kanban-plugin: board', '---', '', '## New', '- [ ] old card', '', '## Roadmap Review', '- [ ] other', '', '%% kanban:settings', '{}', '%%'].join('\n');
  const out = addCard(board, card).split('\n');
  assert.deepEqual(out.slice(4, 7), ['## New', '- [ ] old card', card]);
  assert.equal(out.filter((l) => l === card).length, 1);
  assert.ok(out.includes('## Roadmap Review') && out.includes('- [ ] other'));
});

test('without "## New" it falls back to "## Ideas"', () => {
  const board = ['## Ideas', '', '## Backlog', '- [ ] b'].join('\n');
  assert.deepEqual(addCard(board, card).split('\n').slice(0, 2), ['## Ideas', card]);
});

test('with neither column there is no card', () => {
  assert.equal(addCard('## Backlog\n- [ ] b', card), null);
});
