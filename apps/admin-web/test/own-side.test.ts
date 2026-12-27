import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ownSideTitles } from '../../web/src/components/__tests__/own-side';

const src = join(__dirname, '../src');
const globals = join(src, 'app/globals.css');

test('a title, name or description on a line of its own starts at the page’s side, whatever language it is in', () => {
  const { ok, wrong } = ownSideTitles({ src, css: [globals, join(__dirname, '../../../packages/fanous-tokens/nav/aun-nav.css')] });
  assert.deepEqual(wrong, [], 'add the own-dir class to these (dir="auto" alone moves them to the other side)');
  assert.ok(ok.length > 30, `the scan sees the admin's titles (${ok.length})`);
  assert.match(readFileSync(globals, 'utf8'), /\.own-dir\[dir='auto'\] \{\s*text-align: -webkit-match-parent;\s*text-align: match-parent;/);
});
