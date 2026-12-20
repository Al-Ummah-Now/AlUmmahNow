import { test } from 'node:test';
import assert from 'node:assert/strict';
import { arabicCategory, parseAllowlist, scanText } from '../check-arabic-count-nouns.ts';

const problems = (line: string) => scanText('apps/web/src/x.ts', line).map((f) => f.problem);

test('flags the owner-reported «أطول من {max} حرفًا» and other placeholders before a counted noun', () => {
  assert.equal(problems("  tooLong: 'أطول من {max} حرفًا',").length, 1);
  assert.equal(problems('  label: `منذ ${days} يومًا`,').length, 1);
  assert.equal(problems("  hint: 'خلال {{n}} ساعات'").length, 1);
});

test('accepts a full plural select and rejects a select with a missing or wrong form', () => {
  assert.deepEqual(problems("  t: 'أطول من {max, plural, one {حرف واحد} two {حرفين} few {# أحرف} many {# حرفًا} other {# حرف}}',"), []);
  assert.ok(problems("  t: '{n, plural, few {# أيام} many {# يومًا} other {# يوم}}'").some((p) => p.includes('`one`')));
  assert.ok(problems("  t: '{n, plural, one {يوم واحد} two {يومان} few {# يومًا} many {# يومًا} other {# يوم}}'").some((p) => p.includes('`few`')));
  assert.ok(problems("  t: '{n, plural, one {# يوم} two {يومان} few {# أيام} many {# يومًا} other {# يوم}}'").some((p) => p.includes('`one`')));
});

test('checks written numbers by their CLDR category', () => {
  assert.deepEqual(problems("  a: 'آخر ٣٠ يومًا'"), []);
  assert.deepEqual(problems("  a: 'حتى ١٠٠ حرف'"), []);
  assert.equal(problems("  a: 'أطول من ١٠٠ حرفًا'").length, 1);
  assert.equal(problems("  a: 'خلال ٧ يومًا'").length, 1);
  assert.equal(problems("  a: 'منذ ١ يوم'").length, 1);
});

test('skips names that are not counts, comments and Latin-only lines', () => {
  assert.deepEqual(problems("  a: 'أضاف {actor} مرئيًا'"), []);
  assert.deepEqual(problems("  // أطول من {max} حرفًا"), []);
  assert.deepEqual(problems("  a: 'Longer than {max} characters'"), []);
});

test('arabicCategory follows CLDR', () => {
  assert.deepEqual([0, 1, 2, 3, 10, 11, 99, 100, 101, 102, 103, 111, 1000].map(arabicCategory),
    ['zero', 'one', 'two', 'few', 'few', 'many', 'many', 'other', 'other', 'other', 'few', 'many', 'other']);
});

test('parses the allowlist', () => {
  assert.deepEqual(parseAllowlist('# header\napps/a.ts\tfoo {count} دفعةً  # count already has its noun\n'), [{ file: 'apps/a.ts', snippet: 'foo {count} دفعةً' }]);
});
