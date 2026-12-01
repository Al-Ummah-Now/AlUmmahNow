import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captionTitleExcerpt, hasOnlyPlaceholderTitles, isPlaceholderTitle, parseTitleSuggestion } from '../src/title-suggestion.ts';

test('matches the Tools placeholder fixtures', () => {
  const cases = JSON.parse(readFileSync(new URL('./fixtures/title-placeholders.json', import.meta.url), 'utf8')) as Array<[string, boolean]>;
  for (const [title, expected] of cases) assert.equal(isPlaceholderTitle(title), expected, title);
  assert.equal(hasOnlyPlaceholderTitles('Untitled', { ar: 'شرح كتاب الزكاة' }), false);
});

test('keeps the beginning and late passages, bounded and without Quran markers', () => {
  const excerpt = captionTitleExcerpt([
    { startMs: 0, text: 'First lesson {quotation} ' + 'أ'.repeat(4500) },
    { startMs: 600_000, text: 'A later passage ⟦Q1⟧' },
    { startMs: 1_200_000, text: 'The conclusion' },
  ]);
  assert.match(excerpt, /First lesson/);
  assert.match(excerpt, /A later passage/);
  assert.match(excerpt, /The conclusion/);
  assert.doesNotMatch(excerpt, /quotation|⟦/);
  assert.ok(excerpt.length <= 3000);
});

test('requires descriptive bilingual text in the platform register', () => {
  assert.deepEqual(parseTitleSuggestion({ en: 'Explanation of the Book of Zakah', ar: 'شرح كتاب الزكاة' }), {
    en: 'Explanation of the Book of Zakah', ar: 'شرح كتاب الزكاة',
  });
  assert.equal(parseTitleSuggestion({ en: 'Untitled', ar: 'شرح كتاب الزكاة' }), null);
  assert.equal(parseTitleSuggestion({ en: 'Zakah', ar: 'فيديو الزكاة' }), null);
});

test('uses early and late speech when the published track starts after the first two minutes', () => {
  const excerpt = captionTitleExcerpt([
    { startMs: 135_000, text: 'Opening of the Book of Zakah' },
    { startMs: 360_000, text: 'Rulings on zakah for trade goods' },
    { startMs: 600_000, text: 'Summary of the obligations' },
  ]);
  assert.match(excerpt, /^Opening of the Book of Zakah/);
  assert.match(excerpt, /Rulings on zakah for trade goods/);
  assert.match(excerpt, /Summary of the obligations/);
});
