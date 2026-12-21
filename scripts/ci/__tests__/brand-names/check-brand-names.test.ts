import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ALLOWLIST, lowered, problems, scanRepo, scanText, type Allowlist } from '../../check-brand-names.ts';

const root = resolve(import.meta.dirname, '..', '..', '..', '..');

test('finds the name and the domains where a visitor or a request would meet them', () => {
  const bad = [
    "const a = 'Al Ummah Now';",
    "const a = 'أهلًا بك في الأمة الآن';",
    "const a = 'النشرة البريدية للأمة الآن';",
    "const a = 'Al\\u00a0Ummah\\u00a0Now';",
    'const a = `https://videos.${env}alummahnow.net/x`;',
    'const a = /^videos\\.alummahnow\\.net$/;',
    "const a = host.endsWith('.alummahnow.org');",
  ];
  for (const line of bad) assert.equal(scanText('apps/x/src/a.ts', line).length, 1, line);
  assert.equal(scanText('apps/x/src/a.tsx', "const a = <p>Don't leave Al Ummah Now</p>;").length, 1);
  assert.equal(scanText('apps/x/public/site.webmanifest', '{\n  "name": "Al Ummah Now Videos"\n}')[0].line, 2);
});

test('leaves comments, import paths, placeholders and resource names alone', () => {
  const good = [
    '// Al Ummah Now says so (alummahnow.net)',
    '/** alummahnow.net */ const a = 1;',
    "import { x } from '@al-ummah/alummahnow';",
    "const a = 'Welcome to {brand}, {brandSite}';",
    "const queue = 'al-ummah-now-media';",
  ];
  for (const line of good) assert.deepEqual(scanText('apps/x/src/a.ts', line), [], line);
  assert.deepEqual(scanText('apps/x/src/a.css', '/* Al Ummah Now */\n.a { color: red }'), []);
});

test('a new name, a raised count and a stale or unexplained entry fail', () => {
  const hit = (file: string) => ({ file, line: 1, text: 'Al Ummah Now' });
  const why = 'Kept because of a reason';
  assert.deepEqual(problems([hit('a.ts')], { [why]: { 'a.ts': 1 } }), []);
  assert.equal(problems([hit('b.ts')], { [why]: { 'a.ts': 0 } }).length, 2);
  assert.match(problems([hit('a.ts'), hit('a.ts')], { [why]: { 'a.ts': 1 } })[0], /2 hard-coded .* 1 allowed/);
  assert.match(problems([], { [why]: { 'a.ts': 1 } })[0], /now has 0/);
  assert.match(problems([hit('a.ts')], { legacy: { 'a.ts': 1 } })[0], /doesn't say why/);
  assert.deepEqual(lowered([hit('a.ts')], { [why]: { 'a.ts': 3, 'gone.ts': 1 } }), { [why]: { 'a.ts': 1 } });
});

test('the repository passes', () => {
  const allowed = JSON.parse(readFileSync(join(root, ALLOWLIST), 'utf8')) as Allowlist;
  assert.deepEqual(problems(scanRepo(root), allowed), []);
});
